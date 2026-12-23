import assert from "node:assert/strict";
import test from "node:test";
import * as lifecycle from "../lib/daemon-lifecycle.mjs";
import * as compat from "../lib/chatgpt-compat.mjs";

const OWN_COMMAND = `"magpie-bun.exe" "${lifecycle.DAEMON_SCRIPT}"`;
const OTHER_COMMAND = '"magpie-bun.exe" "D:\\other-checkout\\lib\\compat-daemon.mjs"';

function fixture() {
  const system = {
    now: 100000,
    pids: [],
    heartbeat: null,
    owners: new Map(),
    creations: new Map(),
    tasks: [],
    kills: [],
    onTask: () => ({ ok: true }),
    onKill: () => { system.pids = []; return true; },
    onSleep: () => {},
    onOwner: () => {},
    taskOwner: "missing",
    own(pid) {
      system.pids = [pid];
      system.owners.set(pid, OWN_COMMAND);
      system.creations.set(pid, String(system.now));
    },
    beat(pid, at = system.now) {
      system.heartbeat = JSON.stringify({ at, pid, script: lifecycle.DAEMON_SCRIPT, createdAt: system.creations.get(pid) || String(at) });
    }
  };
  const daemon = lifecycle.createDaemonLifecycle({
    now: () => system.now,
    readHeartbeat: () => system.heartbeat,
    listeningPids: () => system.pids,
    processOwner: (pid) => {
      system.onOwner(pid);
      return { pid, commandLine: system.owners.get(pid) || "node.exe", createdAt: system.creations.get(pid) || null };
    },
    taskOwnership: () => system.taskOwner,
    runTask: (args) => {
      system.tasks.push(args[0]);
      const result = system.onTask(args[0]);
      if (result.ok && args[0] === "/Create") {
        assert.equal(args.includes("/F"), false);
        system.taskOwner = "ours";
      }
      if (result.ok && args[0] === "/Delete") system.taskOwner = "missing";
      return result;
    },
    kill: (pid, owner) => {
      assert.equal(owner.createdAt, system.creations.get(pid));
      system.kills.push(pid);
      return system.onKill(pid);
    },
    sleep: async (ms) => { system.now += ms; system.onSleep(); },
    command: () => "fake daemon command"
  });
  return { system, daemon };
}

test("原有生命周期导出保持兼容", () => {
  for (const name of ["ensureDaemon", "stopDaemon", "daemonStatus", "daemonListening", "portOwner", "portBusy", "isCompatDaemonOwner", "isOurDaemonPid"]) {
    assert.equal(compat[name], lifecycle[name]);
  }
});

test("监听 PID 解析覆盖 IPv4、IPv6、多进程和远端端口", () => {
  const netstat = [
    "  TCP 127.0.0.1:8000   0.0.0.0:0  LISTENING 42",
    "  TCP [::1]:8000       [::]:0     LISTENING 42",
    "  TCP 0.0.0.0:8000     0.0.0.0:0  LISTENING 43",
    "  TCP 127.0.0.1:8888   127.0.0.1:8000 LISTENING 44",
    "  TCP 127.0.0.1:8000   127.0.0.1:8001 ESTABLISHED 45",
    "  TCP 127.0.0.1:18000  0.0.0.0:0  LISTENING 46"
  ].join("\n");
  assert.deepEqual(lifecycle.parseListeningPids(netstat, 8000), [42, 43]);
});

test("心跳兼容纯时间戳及 PID 格式，过期和未来时间无效", () => {
  assert.deepEqual(lifecycle.parseHeartbeat("100000", 100001), { alive: true, pid: null });
  assert.deepEqual(lifecycle.parseHeartbeat('{"at":100000,"pid":42}', 100001), { alive: true, pid: 42 });
  assert.equal(lifecycle.parseHeartbeat("100000", 120000).alive, false);
  assert.equal(lifecycle.parseHeartbeat("100000", 99999).alive, false);
  assert.equal(lifecycle.parseHeartbeat("broken", 100000).alive, false);
  assert.equal(lifecycle.parseHeartbeat('{"at":100000,"pid":-1}', 100001).alive, false);
});

test("健康判定要求监听 PID 与心跳对应，旧心跳由命令行确认", async () => {
  const { system, daemon } = fixture();
  system.beat(41);
  assert.equal(daemon.daemonStatus().running, false);
  system.own(42);
  assert.equal(daemon.daemonStatus().listening, true);
  assert.equal(daemon.daemonStatus().running, false);
  system.heartbeat = String(system.now);
  assert.equal(daemon.daemonStatus().running, true);
  system.beat(42);
  assert.equal((await daemon.ensureDaemon()).reused, true);
  assert.equal(daemon.daemonStatus().running, true);
  assert.deepEqual(system.tasks, []);
  assert.deepEqual(system.kills, []);
});

test("外部占用、多 PID 或监听检测失败时拒绝启动并禁止强杀", async () => {
  for (const pids of [[91], [42, 91], null]) {
    const { system, daemon } = fixture();
    system.own(42);
    system.beat(42);
    system.pids = pids;
    const result = await daemon.ensureDaemon();
    assert.equal(result.running, false);
    assert.match(result.lastError, /port 8000/);
    assert.deepEqual(system.tasks, []);
    await daemon.stopDaemon();
    assert.deepEqual(system.kills, []);
    assert.deepEqual(system.tasks, []);
  }
});

test("另一 checkout 的同名脚本及其心跳不能证明本插件归属", async () => {
  assert.equal(lifecycle.isCompatDaemonOwner({ commandLine: OTHER_COMMAND }), true);
  for (const heartbeat of [
    "100000",
    '{"at":100000,"pid":42}',
    JSON.stringify({ at: 100000, pid: 42, script: "D:\\other-checkout\\lib\\compat-daemon.mjs", createdAt: "100000" })
  ]) {
    const { system, daemon } = fixture();
    system.own(42);
    system.owners.set(42, OTHER_COMMAND);
    system.heartbeat = heartbeat;
    assert.equal(daemon.daemonStatus().state, "conflict");
    assert.equal((await daemon.ensureDaemon()).running, false);
    assert.equal((await daemon.stopDaemon()).running, false);
    assert.deepEqual(system.kills, []);
    assert.deepEqual(system.tasks, []);
  }
});

test("仅将当前脚本作为另一程序的参数时不认作 daemon，兼容 bun run 启动", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.heartbeat = String(system.now);
  system.owners.set(42, `node.exe other.mjs "${lifecycle.DAEMON_SCRIPT}"`);
  assert.equal(daemon.daemonStatus().state, "conflict");
  await daemon.stopDaemon();
  assert.deepEqual(system.kills, []);
  system.owners.set(42, `magpie-bun.exe run "${lifecycle.DAEMON_SCRIPT}"`);
  assert.equal(daemon.daemonStatus().running, true);
});

test("旧版带 PID 的心跳需核对当前绝对脚本路径", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.heartbeat = '{"at":100000,"pid":42}';
  assert.equal((await daemon.ensureDaemon()).reused, true);
  assert.deepEqual(system.tasks, []);
});

test("端口空闲但同名计划任务属于其他 checkout 时不覆盖或停止任务", async () => {
  const { system, daemon } = fixture();
  system.taskOwner = "foreign";
  assert.match((await daemon.ensureDaemon()).lastError, /task ownership/);
  await daemon.stopDaemon();
  assert.deepEqual(system.tasks, []);
  assert.deepEqual(system.kills, []);
});

test("现有自家计划任务直接运行，关闭时删除自家任务", async () => {
  const { system, daemon } = fixture();
  system.taskOwner = "ours";
  system.onTask = (action) => {
    if (action === "/Run") { system.own(42); system.beat(42); }
    if (action === "/End") system.pids = [];
    return { ok: true };
  };
  assert.equal((await daemon.ensureDaemon()).running, true);
  assert.deepEqual(system.tasks, ["/Run"]);
  assert.equal((await daemon.stopDaemon()).lastError, null);
  assert.deepEqual(system.tasks, ["/Run", "/End", "/Delete"]);
  assert.deepEqual(system.kills, []);
});

test("任务归属查询失败或自家任务无法删除时报告关闭失败", async () => {
  const { system, daemon } = fixture();
  system.taskOwner = "unknown";
  assert.match((await daemon.stopDaemon()).lastError, /scheduled task cleanup/);
  assert.deepEqual(system.tasks, []);
  system.taskOwner = "ours";
  system.onTask = () => ({ ok: false });
  assert.match((await daemon.stopDaemon()).lastError, /scheduled task cleanup/);
  assert.deepEqual(system.tasks, ["/End", "/Delete"]);
});

test("启动等待只看实际健康，残留心跳不能提前通过", async () => {
  const { system, daemon } = fixture();
  system.beat(41);
  system.onSleep = () => {
    if (system.now === 100400) system.own(42);
    if (system.now === 100800) system.beat(42);
  };
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, true);
  assert.equal(result.reused, false);
  assert.equal(system.now, 100800);
  assert.deepEqual(system.tasks, ["/Create", "/Run"]);
  assert.deepEqual(system.kills, []);
});

test("启动超时仍然只有旧心跳时报告失败", async () => {
  const { system, daemon } = fixture();
  system.beat(41);
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, false);
  assert.match(result.lastError, /heartbeat timeout/);
  assert.equal(system.now, 108000);
  assert.deepEqual(system.kills, []);
});

test("已监听的进程有就绪窗口，恢复心跳时不重启", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.onSleep = () => { if (system.now >= 104000) system.beat(42); };
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, true);
  assert.equal(result.reused, true);
  assert.deepEqual(system.tasks, []);
  assert.deepEqual(system.kills, []);
});

test("确认故障进程超过就绪时间才重启，旧 PID 退出后才创建任务", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42, 70000);
  system.onKill = () => {
    assert.equal(system.now, 108000);
    system.pids = [];
    return true;
  };
  system.onTask = (action) => {
    if (action === "/Create") assert.deepEqual(system.pids, []);
    if (action === "/Run") { system.own(43); system.beat(43); }
    return { ok: true };
  };
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, true);
  assert.equal(result.pid, 43);
  assert.deepEqual(system.kills, [42]);
  assert.deepEqual(system.tasks, ["/Create", "/Run"]);
});

test("等待期间 magpie 替换进程时复用新进程，禁止杀掉替代 PID", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.onSleep = () => {
    if (system.now === 100400) system.own(43);
    if (system.now === 100800) system.beat(43);
  };
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, true);
  assert.equal(result.pid, 43);
  assert.deepEqual(system.kills, []);
  assert.deepEqual(system.tasks, []);
});

test("等待期间 PID 被同路径新进程复用时，创建时间区分两次实例", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.onSleep = () => {
    if (system.now === 100400) system.own(42);
    if (system.now === 100800) system.beat(42);
  };
  const result = await daemon.ensureDaemon();
  assert.equal(result.running, true);
  assert.equal(result.createdAt, "100400");
  assert.deepEqual(system.kills, []);
  assert.deepEqual(system.tasks, []);
});

test("停止时重新确认 PID，命令行查询期间监听者改变则不杀", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42);
  system.onOwner = () => { system.own(43); system.beat(43); };
  const result = await daemon.stopDaemon();
  assert.equal(result.running, true);
  assert.equal(result.respawned, true);
  assert.equal(result.pid, 43);
  assert.equal(result.lastError, null);
  assert.deepEqual(system.kills, []);
});

test("PID 复用后命令行无法证明归属时即使心跳匹配也禁止强杀", async () => {
  const { system, daemon } = fixture();
  system.pids = [42];
  system.beat(42);
  const result = await daemon.stopDaemon();
  assert.deepEqual(system.kills, []);
  assert.match(result.lastError, /still holds port/);
});

test("无法确认创建时间时保留进程并报告结束失败", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.creations.delete(42);
  system.heartbeat = '{"at":100000,"pid":42}';
  const result = await daemon.stopDaemon();
  assert.equal(result.running, true);
  assert.match(result.lastError, /still holds port/);
  assert.deepEqual(system.kills, []);
});

test("停止前同路径同 PID 的创建时间变化，不结束替代进程", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42);
  system.onOwner = () => {
    system.now += 100;
    system.own(42);
    system.beat(42);
  };
  const result = await daemon.stopDaemon();
  assert.equal(result.running, true);
  assert.equal(result.respawned, true);
  assert.equal(result.createdAt, "100100");
  assert.equal(result.lastError, null);
  assert.deepEqual(system.kills, []);
});

test("停止后 magpie 重拉返回真实状态并保留新进程心跳", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42);
  system.onKill = () => { system.own(43); system.beat(43); return true; };
  const result = await daemon.stopDaemon();
  assert.equal(result.running, true);
  assert.equal(result.respawned, true);
  assert.equal(result.pid, 43);
  assert.equal(result.lastError, null);
  assert.equal(daemon.daemonStatus().running, true);
  assert.equal(JSON.parse(system.heartbeat).pid, 43);
  assert.deepEqual(system.kills, [42]);
});

test("停止失败时仍占用端口的原 PID 会被报告，不伪造关闭状态", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42);
  system.onKill = () => false;
  const result = await daemon.stopDaemon();
  assert.equal(result.running, true);
  assert.equal(result.respawned, false);
  assert.match(result.lastError, /still holds port/);
  assert.equal(system.now, 102000);
  assert.deepEqual(system.kills, [42]);
});

test("停止释放端口后即使残留心跳也真实显示已停止", async () => {
  const { system, daemon } = fixture();
  system.own(42);
  system.beat(42);
  const result = await daemon.stopDaemon();
  assert.equal(result.running, false);
  assert.equal(result.listening, false);
  assert.equal(result.lastError, null);
  assert.equal(daemon.daemonStatus().running, false);
});
