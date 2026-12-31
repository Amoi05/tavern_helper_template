# ST Helper

本项目基于 tavern_helper_template, 用于编写酒馆助手 (Tavern Helper) 所支持的前端界面或脚本: 每个项目都是 `src/`
下的一个独立文件夹, 以无沙盒 iframe 形式在酒馆前台 (前端界面) 或后台 (脚本) 运行, 可使用酒馆助手接口与酒馆交互.

## 环境

- TauriTavern(tt酒馆/tt)：基于 SillyTavern(st/酒馆) 重构的分支，前端同步上游，并存在部分自创API，后端用 Rust 替换了 Node.js。
- 当前插件优先适配 TauriTavern
- 插件处于测试阶段与测试仓库，未分发，涉及变量结构修改不用考虑兼容和旧变量清理

## 目录结构

- `src/`: 实际编写的前端界面或脚本项目; 同时有 `index.ts` 和 `index.html` 的是前端界面, 仅有 `index.ts` 的是脚本
- `初始模板/`: 前端界面、脚本、流式楼层界面、MVU 角色卡的新建项目模板
- `示例/`: 示例项目 (前端界面、脚本、流式楼层界面、MVU 角色卡), 编写时参考其中的代码; 不要删除
- `util/`: 工具函数 (`script.ts`、`common.ts`、`mvu.ts`、`streaming.ts` 等)
- `@types/`: 酒馆助手、酒馆、MVU 变量框架的类型定义, 接口可直接调用, 无需导入
- `dist/`: webpack 打包产物, 由 `pnpm build` 或 GitHub Actions 生成
- `slash_command.txt`: 酒馆 STScript 命令列表
- `tavern_sync.yaml`、`tavern_sync.mjs`: 酒馆预设/世界书/角色卡同步脚本与配置
- `.vscode/launch.json`: 调试酒馆网页的 `url` (当前 Chrome 配置为 `http://tauri.localhost`)
- `.github/workflows/`: 自动打包 (`bundle.yaml`)、依赖更新 (`bump_deps.yaml`)、模板同步 (`sync_template.yaml`)

## 常用命令

```bash
pnpm build        # 打包 src 与示例到 dist (production)
pnpm build:dev    # 开发模式打包
pnpm watch        # 监听源码改动并实时打包
pnpm lint         # eslint 检查
pnpm lint:fix     # eslint 自动修复
pnpm format       # prettier 格式化
pnpm dump         # 生成 MVU schema (node dump_schema.ts)
node tavern_sync.mjs <pull|push|watch|bundle> ...   # 酒馆预设/世界书/角色卡同步
```

## 项目规则

详细编写规范位于 `.codebuddy/rules/`:

- 总是生效: `项目基本概念.md`、`酒馆变量.md`、`mcp.md`
- 按需读取: `前端界面.md`、`脚本.md`、`酒馆助手接口.md`、`mvu变量框架.md`、`mvu角色卡.md`

## 其他约定

- 使用 MCP 工具读取或操纵已打开浏览器中的酒馆网页; 通过 `酒馆助手-实时监听-允许监听`
  开关启用热重载, 代码改动后无需手动`pnpm build`, 直接查看网页即可.
