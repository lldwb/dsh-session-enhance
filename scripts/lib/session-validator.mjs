/**
 * 从已安装的 DSH `app.asar` 抽出官方会话日志校验器并调用。
 *
 * DSH 0.3.0-rc.2 起，`Session` 类不再从 `@deepseek-ai/dsh-session` 导出，
 * `Session.fromRestore` 已被移除；完整的日志校验（header / 事件信封 / seq 连续 /
 * 继承边界 + surface 重放）改由 `@deepseek-ai/dsh-session-store` 的
 * `validateSessionLog(header, events)` 提供。本模块的依赖闭包按 ESM import 扫描补齐，
 * 产物落在系统临时目录（不修改 DSH 安装目录）。
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

/** 默认的 DSH 安装路径（Windows 桌面版；其他平台用 --asar 显式指定）。 */
export const DEFAULT_ASAR = 'C:\\Users\\32471\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar';

/** 默认的校验器解包目录（进程间复用，避免每次重解 240MB 的 asar 头）。 */
export const VALIDATOR_DIR = join(tmpdir(), 'dsh-session-repair-validator');

/** 校验器所在的根包（`@deepseek-ai/dsh-session` 提供消息派生与事件类型，store 提供 validateSessionLog）。 */
const ROOT_PACKAGES = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store'];

/**
 * 从 `app.asar` 抽出会话校验所需的官方包。
 * @param {string} asar - `app.asar` 绝对路径。
 * @param {string} outDir - 解包目标目录。
 * @returns {string} `@deepseek-ai/dsh-session-store/lib/index.js` 的绝对路径。
 */
export function extractValidatorClosure(asar, outDir) {
  const fd = fs.openSync(asar, 'r');
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    const headerSectionSize = sizeBuf.readUInt32LE(4);
    const jsonLength = sizeBuf.readUInt32LE(12);
    const headerBuf = Buffer.alloc(jsonLength);
    fs.readSync(fd, headerBuf, 0, jsonLength, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));
    const dataStart = 8 + headerSectionSize;

    const files = new Map();
    const walk = (node, prefix) => {
      for (const [name, value] of Object.entries(node.files ?? {})) {
        const path = prefix === '' ? name : `${prefix}/${name}`;
        if (value.files) walk(value, path);
        else files.set(path, { size: Number(value.size ?? 0), offset: Number(value.offset ?? 0) });
      }
    };
    walk(header, '');

    const readInner = (inner) => {
      const entry = files.get(inner);
      if (entry === undefined) return undefined;
      const buf = Buffer.alloc(entry.size);
      fs.readSync(fd, buf, 0, entry.size, dataStart + entry.offset);
      return buf;
    };

    const packageOf = (spec) => {
      const parts = spec.split('/');
      return spec.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    };

    const queue = [...ROOT_PACKAGES];
    const done = new Set();
    while (queue.length > 0) {
      const pkg = queue.shift();
      if (done.has(pkg)) continue;
      done.add(pkg);
      const prefix = `dsh/node_modules/${pkg}/`;
      for (const [inner] of files) {
        if (!inner.startsWith(prefix)) continue;
        const rel = inner.slice(prefix.length);
        if (!/^(lib\/.*\.(js|mjs|cjs)|package\.json)$/.test(rel)) continue;
        const dest = join(outDir, 'node_modules', pkg, rel.replaceAll('/', '\\'));
        fs.mkdirSync(dirname(dest), { recursive: true });
        fs.writeFileSync(dest, readInner(inner));
      }
      const base = join(outDir, 'node_modules', pkg);
      const scan = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            scan(full);
            continue;
          }
          if (!/\.(js|mjs|cjs)$/.test(entry.name)) continue;
          const text = fs.readFileSync(full, 'utf8');
          for (const m of text.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
            const spec = m[1];
            if (spec.startsWith('.') || spec.startsWith('node:')) continue;
            const dep = packageOf(spec);
            if (!done.has(dep) && !queue.includes(dep)) queue.push(dep);
          }
        }
      };
      scan(base);
    }
    return join(outDir, 'node_modules', '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 用 DSH 官方的 `validateSessionLog` 校验一份事件日志。
 *
 * @param {object} header - 会话 header（`type: 'session'` 的那条记录）。
 * @param {object[]} events - 会话事件（`seq` 从 0 连续）。
 * @param {string} [asarPath] - `app.asar` 路径；省略用默认 Windows 安装路径。
 * @param {string} [outDir] - 校验器解包目录；省略用系统临时目录。
 * @returns {Promise<{ events: number }>} 校验通过时返回事件数；失败抛错。
 */
export async function validateWithDsh(header, events, asarPath = DEFAULT_ASAR, outDir = VALIDATOR_DIR) {
  if (!fs.existsSync(asarPath)) {
    throw new Error(`找不到 DSH 安装包：${asarPath}（用 --asar 指定 app.asar 路径）`);
  }
  const entry = extractValidatorClosure(asarPath, outDir);
  const { validateSessionLog } = await import(pathToFileURL(entry).href);
  validateSessionLog(header, events);
  return { events: events.length };
}
