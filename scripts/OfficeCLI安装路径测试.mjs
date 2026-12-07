#!/usr/bin/env node
/**
 * OfficeCLI 安装器落点测试（回归）
 *
 * 背景：2026-11-30 发现 Windows 上安装器写入 bin/officecli（无 .exe），
 * 而运行时只解析 bin/officecli.exe（server/平台/外部二进制.mjs），
 * 结果 `npm run setup` 成功但随包二进制仍是旧版——"假升级"。
 *
 * 直接断言安装器导出的纯函数，不下载、不写文件。
 */
import assert from "node:assert/strict";
import { binNameFor } from "./install-officecli.mjs";

assert.equal(binNameFor("win32"), "officecli.exe", "Windows 必须写到 officecli.exe");
assert.equal(binNameFor("darwin"), "officecli", "macOS 写入无扩展名的 officecli");
assert.equal(binNameFor("linux"), "officecli", "Linux 写入无扩展名的 officecli");

console.log("OfficeCLI 安装路径测试：通过");
