import { createRequire } from "node:module";
import path from "node:path";

// Creator 重新加载扩展时通常只丢掉入口模块。子模块还留在 require 缓存里，
// 预检测会继续跑第一次加载的那份代码。入口执行前先清掉本扩展目录下的缓存。
const nodeRequire = createRequire(__filename);
const root = path.resolve(__dirname, "..") + path.sep;
const mainFile = path.join(__dirname, "main.js");

for (const key of Object.keys(nodeRequire.cache)) {
    if (key.startsWith(root) && key !== __filename && key !== mainFile) {
        delete nodeRequire.cache[key];
    }
}
