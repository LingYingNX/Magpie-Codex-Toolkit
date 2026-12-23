import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { writeJson } from "./atomic.mjs";

function message(error) {
  return String(error?.message || error);
}

function roundMs(start) {
  return Math.round((performance.now() - start) * 10) / 10;
}

// 跑一组步骤；关闭时继续清理，开启时首错停止。
export async function runSteps(steps, { collector = null, stopOnError = false } = {}) {
  const errors = [];
  for (const [label, fn] of steps) {
    const start = performance.now();
    try {
      await fn();
      collector?.push({ label, ms: roundMs(start), error: null });
    } catch (error) {
      const reason = message(error);
      errors.push(label + ": " + reason);
      collector?.push({ label, ms: roundMs(start), error: reason });
      if (stopOnError) throw error;
    }
  }
  return errors;
}

// 先持久化每个可能产生副作用的步骤，再执行。恢复时只补偿已尝试的步骤，
// 包括执行到一半抛错的步骤；关闭失败则保留未完成清单以便重试。
export function createInjectionLifecycle({ journalFile, operations, readState, onTiming = () => {} }) {
  const order = ["certificate", "virtual login", "launch env", "daemon", "config"];
  const cleanupOrder = ["daemon", "launch env", "certificate", "virtual login", "config", "takeover"];
  let lastTimings = null;
  let lastError = null;
  let running = false;

  function journal() {
    try {
      const value = JSON.parse(fs.readFileSync(journalFile, "utf8"));
      if (!["enabling", "disabling", "rollback", "recovering"].includes(value.phase) ||
          !Array.isArray(value.pending) || value.pending.some((step) => !cleanupOrder.includes(step))) {
        throw new Error("invalid injection journal");
      }
      return value;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  function save(record) {
    writeJson(journalFile, record);
  }

  function clear() {
    try { fs.unlinkSync(journalFile); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async function clean(record, steps) {
    save(record);
    const tasks = cleanupOrder.filter((label) => record.pending.includes(label)).map((label) => [label, async () => {
      await operations[label].disable({ rollback: record.phase === "rollback" });
      record.pending = record.pending.filter((step) => step !== label);
      save(record);
    }]);
    const errors = await runSteps(tasks, { collector: steps });
    if (errors.length) {
      record.error = errors.join("; ");
      save(record);
    } else clear();
    return errors;
  }

  async function enable({ recovering, record, steps }) {
    const phase = recovering ? "recovering" : "enabling";
    record = record?.phase === phase ? record : { phase, pending: [], error: null };
    save(record);
    try {
      const tasks = order.map((label) => [label, async () => {
        // 已经健康的外部依赖不属于这次操作的补偿范围。
        if (await operations[label].healthy?.()) return;
        if (!record.pending.includes(label)) {
          record.pending.push(label);
          save(record);
        }
        await operations[label].enable({ recovering });
      }]);
      await runSteps(tasks, { collector: steps, stopOnError: true });
      // 核心配置已成功。CDP 未就绪不会使已成功的注入失效。
      clear();
    } catch (error) {
      const reason = message(error);
      if (recovering) {
        record.error = reason;
        save(record);
        return reason;
      }
      record.phase = "rollback";
      record.error = reason;
      const failures = await clean(record, steps);
      return [reason, ...failures].join("; ");
    }
    const cdpErrors = await runSteps([["takeover start", () => operations.takeover.enable({ recovering })]], { collector: steps });
    return cdpErrors.join("; ") || null;
  }

  async function execute(action) {
    if (running) throw new Error("injection busy");
    running = true;
    lastError = null;
    const steps = [];
    const started = performance.now();
    let enabling = action !== "disable";
    try {
      const record = journal();
      if (record?.phase === "enabling" || record?.phase === "rollback" || record?.phase === "disabling") {
        enabling = false;
        const phase = record.phase === "enabling" ? "rollback" : record.phase;
        const errors = await clean({ ...record, phase }, steps);
        lastError = errors.join("; ") || null;
      } else if (action === "disable") {
        const errors = await clean({ phase: "disabling", pending: [...cleanupOrder], error: null }, steps);
        lastError = errors.join("; ") || null;
      } else if (action === "recover" && !readState().enabled) {
        enabling = false;
        // 老版本可能在写开关状态之前崩溃；只修复确有残留的配置或登录/环境/证书。
        if (readState().injected || await operations["virtual login"].healthy?.() ||
            await (operations["launch env"].residual || operations["launch env"].healthy)?.() ||
            await (operations.certificate.residual || operations.certificate.healthy)?.()) {
          const errors = await clean({ phase: "disabling", pending: [...cleanupOrder], error: null }, steps);
          lastError = errors.join("; ") || null;
        }
      } else {
        lastError = await enable({ recovering: action === "recover" || record?.phase === "recovering", record, steps });
      }
    } catch (error) {
      lastError = message(error);
    } finally {
      lastTimings = { at: new Date().toISOString(), enabling, totalMs: roundMs(started), steps };
      try { onTiming(lastTimings); } catch {}
      running = false;
    }
    return status();
  }

  function status() {
    let record;
    try { record = journal(); } catch (error) {
      return { phase: "error", pending: [], lastError: message(error), lastTimings, running };
    }
    return {
      phase: record?.phase || (readState().enabled ? "enabled" : "disabled"),
      pending: record?.pending || [],
      pendingDisable: ["enabling", "rollback", "disabling"].includes(record?.phase),
      lastError: lastError || record?.error || null,
      lastTimings,
      running
    };
  }

  return { execute, status };
}
