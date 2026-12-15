"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_module_1 = require("node:module");
const node_path_1 = __importDefault(require("node:path"));
// Creator 重新加载扩展时通常只丢掉入口模块。子模块还留在 require 缓存里，
// 预检测会继续跑第一次加载的那份代码。入口执行前先清掉本扩展目录下的缓存。
const nodeRequire = (0, node_module_1.createRequire)(__filename);
const root = node_path_1.default.resolve(__dirname, "..") + node_path_1.default.sep;
const mainFile = node_path_1.default.join(__dirname, "main.js");
for (const key of Object.keys(nodeRequire.cache)) {
    if (key.startsWith(root) && key !== __filename && key !== mainFile) {
        delete nodeRequire.cache[key];
    }
}
