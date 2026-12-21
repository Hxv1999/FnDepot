#!/usr/bin/env node
// unpack-asar.mjs —— 最小 asar 解包器（不依赖 @electron/asar）
//
// 用法：
//   node unpack-asar.mjs <app.asar> <输出目录> [app.asar.unpacked 目录]
//
// 说明：
//   * asar 文件格式：8 字节 pickle 头（uint32=4、uint32=headerSize）+ header JSON + 数据区
//   * 标了 unpacked:true 的文件内容不在 asar 里，从 app.asar.unpacked 目录按相对路径取
//   * 取不到的（多为 macOS framework 符号链）只告警，不中断
//   * 目录里的 "files" 递归展开；symlink 类型按普通文件处理

import fs from 'node:fs';
import path from 'node:path';

const [, , asarPath, outDir, unpackedDir] = process.argv;
if (!asarPath || !outDir) {
  console.error('usage: node unpack-asar.mjs <app.asar> <outDir> [app.asar.unpacked]');
  process.exit(2);
}

const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(4);
const jsonLen = head.readUInt32LE(12);
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
const index = JSON.parse(jsonBuf.toString('utf8'));
const dataOffset = 8 + headerSize;

let written = 0;
let linked = 0;
const missing = [];

function copyRange(start, size, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const out = fs.openSync(dest, 'w');
  const chunk = Buffer.alloc(Math.min(4 * 1024 * 1024, Math.max(size, 1)));
  let done = 0;
  while (done < size) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - done), start + done);
    if (n <= 0) break;
    fs.writeSync(out, chunk, 0, n);
    done += n;
  }
  fs.closeSync(out);
  written++;
}

function walk(node, rel) {
  if (!node || typeof node !== 'object') return;
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) {
      walk(child, rel ? path.posix.join(rel, name) : name);
    }
    return;
  }
  const dest = path.join(outDir, rel);
  if (node.unpacked) {
    if (!unpackedDir) { missing.push(rel); return; }
    const src = path.join(unpackedDir, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dest); }
      else {
        fs.copyFileSync(src, dest);
        fs.chmodSync(dest, st.mode & 0o777);
      }
      linked++;
    } catch { missing.push(rel); }
    return;
  }
  if (node.link) return; // 硬链条目，内容已在别处
  if (typeof node.offset === 'string' || typeof node.offset === 'number') {
    copyRange(dataOffset + Number(node.offset), Number(node.size), dest);
  }
}

walk(index, '');
fs.closeSync(fd);

console.log(`files written : ${written}`);
console.log(`unpacked files: ${linked}`);
console.log(`missing       : ${missing.length}${missing.length ? ' (示例: ' + missing.slice(0, 3).join(', ') + ')' : ''}`);
