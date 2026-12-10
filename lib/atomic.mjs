import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// 临时文件 + 重命名：三种配置写入路径原先各有一份，改一处漏两处。
export function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp-" + process.pid + "-" + crypto.randomUUID();
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

export function atomicCopy(source, target) {
  atomicWrite(target, fs.readFileSync(source));
}

export function writeJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + "\n");
}
