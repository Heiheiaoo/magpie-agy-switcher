# AGY Switcher (`magpie-agy-switcher`)

面向 **Antigravity 桌面端与 `agy` CLI** 的 [Magpie](https://usemagpie.ai) 页面插件：提供多账号本地库、分组管理、纯官方 `agy` CLI 额度体检与钥匙串安全切号。

![AGY Switcher 界面预览](https://raw.githubusercontent.com/Heiheiaoo/magpie-agy-switcher/main/docs/preview.jpg)

> [!CAUTION]
> **风险提示与免责声明（请务必阅读）**
>
> - 本插件为**非官方第三方工具**，与 Google、Antigravity 及 Magpie 官方无任何关联。
> - 在同一台设备或同一 IP 下管理、频繁切换多个 Google / Antigravity 账号，或批量刷新账号额度，**均可能触发 Google 风控机制，存在要求二次验证、功能受限、掉订阅乃至永久封号的风险**。
> - 尽管本插件仅调用本机官方 `agy` CLI、不包含任何模型反代逻辑也不做后台静默轮询，但**仍无法保证绝对安全或零封号风险**。
> - **本插件按“现状”免费提供，使用本插件产生的一切后果（包括但不限于触发验证、账号受限、掉订阅、封号或数据损失等）均由使用者自行承担，与插件作者无关。** 如无法接受上述风险，请勿安装或使用。

> **定位说明**：本插件**不是**模型 Provider，也**不包含**任何 HTTP 反代逻辑。与侧重只读看额度的 `magpie-agy-usage` 及提供模型接入的 `@magpie-community/opencode-agy-cli-auth` 不同，本插件专注于 **Antigravity 桌面端与 `agy` CLI 的多账号本地管理与一键安全切号**。

## 核心功能

- **多账号库与拖拽分组**：卡片 / 列表双视图，支持新建、重命名、删除分组以及顶部标签栏 / 弹窗内流畅拖拽排序。
- **档位筛选与多维排序**：支持 `ULTRA / PRO / FREE / 异常` 档位筛选，以及按综合配额、Gemini 5h / 周、Claude 5h / 周、刷新时间、切换时间、邮箱排序。
- **100% 官方 `agy` CLI 按需体检**：
  - 额度查询仅在隔离 `HOME` 中调用本机官方 `agy usage --json`（Gemini 5h / 周、Claude 5h / 周）。
  - 档位核对仅通过官方 `agy acp` 握手读取 `_meta.antigravity.tier.id`，**不发送对话 prompt**；批量“智能体检”仅在窗口结构与原档位矛盾或档位未知时按需补查。
  - 批量刷新采用 2 并发错峰排队 + 流式进度条，可随时中止，并汇总掉订阅 / 异常 / 恢复变动。
  - **绝不拿 OAuth Token 直调 Google 内部接口，也不在后台静默轮询。**
- **原子化安全切号**：
  - 仅读写系统钥匙串项（`service="gemini", account="antigravity"`），切前写入 `0600` 备份、写后读回校验、失败自动回滚；不修改设备指纹，也不碰旧版 `state.vscdb`。
  - 切号前检测运行中的 `agy` 进程；macOS 支持优雅退出并自动重开 `Antigravity.app`。
- **灵活添加、迁移与导出**：
  - **官方 Google 登录**：弹窗内自动启动隔离 `agy acp --login`，不覆盖当前桌面端登录。
  - **粘贴 Token / JSON**：支持通用数组 JSON 或逐行 `refresh_token` / `邮箱 refresh_token`。
  - **勾选式只读迁移**：用户主动勾选来源后，才只读扫描本机已有的 Antigravity-Manager、cockpit-tools 分组或 Magpie `agy-cli` 登录，不修改原软件文件。
  - **通用导出**：一键复制全平台通用的 `[{ "email": "...", "refresh_token": "1//..." }]` JSON，同时支持备注、单账号独立代理、隐私打码、切换历史与回收站。

## 安装与前置要求

### 前置要求

- 已安装 [Magpie](https://usemagpie.ai)（`>= 0.1.1340`）
- 本机已安装官方 Antigravity CLI（`agy`）
- 平台支持：
  - **macOS**：完整支持 macOS 钥匙串（`security -i` 原地更新，保留 ACL 不弹框）与 `Antigravity.app` 自动优雅重启。
  - **Linux / WSL**：支持 `~/.gemini/antigravity-cli/antigravity-oauth-token` 回退凭据文件读写与官方 `agy` 额度体检。

### 安装命令

```sh
magpie plugin add magpie-agy-switcher
```

安装并启用后，在 Magpie 顶部 / 侧边栏打开 **「AGY」** 页面即可使用。可在插件选项中修改 `port`（默认 `37429`）。

## 安全与本机读写边界

- **本地服务**：零第三方依赖，仅监听 `127.0.0.1:37429`（可通过插件 `port` 选项更改）；严格校验 `Host` 与 `Origin` 防 DNS 重绑定；每次启动生成随机口令注入页面，所有 `/api/*` 请求必须携带 `X-Agy-Switcher-Key`（`timingSafeEqual` 校验）。
- **外部链接**：`/api/open-url` 仅放行 `https://` 的 Google 官方域名链接（`google.com`、`*.google.com`、`antigravity.google`、`*.google`）。
- **本机写入范围**：
  - 插件数据目录（默认 `<magpie-config-dir>/agy-switcher/`，权限 `0700`，JSON 文件 `0600`）：保存账号库、分组、回收站、历史记录、设置、切前钥匙串备份及隔离 `homes/`。
  - 仅在用户主动点击「切换」时写入系统钥匙串项 `service="gemini", account="antigravity"`（Linux 下为 `~/.gemini/antigravity-cli/antigravity-oauth-token`）。
- **本机只读范围**：仅在用户打开“一键迁移本机”并勾选来源时，只读扫描对应本地路径；不会修改或删除原工具的任何数据。
- **网络请求**：插件本身不向任何外部 API 发起 HTTP 请求；登录与额度查询全部委托本机官方 `agy` 二进制执行。

## 本地开发与测试

```sh
npm test
npm start
```

## 开源与致谢

- **开源协议**：本项目代码以 [MIT License](https://github.com/Heiheiaoo/magpie-agy-switcher/blob/main/LICENSE) 完全开源，源码托管于 [Heiheiaoo/magpie-agy-switcher](https://github.com/Heiheiaoo/magpie-agy-switcher)，零第三方运行时依赖、无混淆代码，欢迎审计与反馈 Issue / PR。
- **灵感与参考致谢**：
  - [Magpie](https://github.com/yetone/magpie) 与 [magpie-community/plugins](https://github.com/magpie-community/plugins)：参考了 Magpie Page 插件架构、主题变量同步、本地回环服务鉴权范式，以及 `agy-cli` 插件坚持仅调用本机官方 `agy` CLI 的低风控设计思路。
  - [jlcodes99/cockpit-tools](https://github.com/jlcodes99/cockpit-tools)：参考了账号配额卡片的直观排布与分组管理体验，并支持从其本地分组配置只读迁移。
  - [lbjlaq/Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager)：参考了多账号筛选排序与批量巡检交互思路，并支持通用 JSON 导出格式与本地账号库只读迁移。
- 以上致谢项目均为各自独立的开源项目并遵循其原有许可证；本插件所有代码均为独立实现，与上述项目作者无隶属关系。

---

## English Overview

**AGY Switcher (`magpie-agy-switcher`)** is an unofficial, local-first [Magpie](https://usemagpie.ai) page plugin for managing and switching multiple **Antigravity Desktop & `agy` CLI** accounts.

### Risk Warning & Disclaimer

- This is an **unofficial third-party plugin** and is not affiliated with Google, Antigravity, or Magpie.
- Managing, switching, or batch-refreshing multiple Google / Antigravity accounts on the same device or IP **carries a risk of triggering Google anti-abuse checks, verification prompts, subscription loss, service restriction, or permanent account suspension/ban**.
- Although this plugin invokes only the official local `agy` CLI with no reverse proxy and no background polling, **zero ban risk cannot be guaranteed**.
- **Use strictly at your own risk.** Provided "as is" under the MIT License; **the author assumes no responsibility or liability for any account verification, restriction, suspension, ban, subscription loss, or data loss resulting from the use of this plugin.**

### Key Highlights

- **Not a model provider or reverse proxy**: Unlike read-only quota monitors (`magpie-agy-usage`) or ACP providers (`@magpie-community/opencode-agy-cli-auth`), AGY Switcher focuses on multi-account organization, drag-sortable groups, on-demand official `agy` CLI quota/tier checks, and atomic Keychain switching.
- **Official CLI only**: Uses isolated virtual `HOME` directories to run official `agy usage --json`, `agy acp` handshake (no chat prompts), and `agy acp --login`. Never sends OAuth tokens directly to internal Google endpoints and never runs background polling.
- **Safe switching**: Updates only the `go-keyring` entry (`service="gemini", account="antigravity"` on macOS Keychain, or `~/.gemini/antigravity-cli/antigravity-oauth-token` on Linux) with `0600` pre-switch backup, read-back verification, automatic rollback on mismatch, and optional graceful restart of `Antigravity.app` on macOS.
- **Local service security**: Zero runtime dependencies, bound strictly to `127.0.0.1:37429` (configurable via the `port` plugin option), protected by `Host`/`Origin` validation and a per-start random `X-Agy-Switcher-Key` header.

```sh
magpie plugin add magpie-agy-switcher
```

### Open Source & Acknowledgements

- **Open Source**: Fully open-sourced under the [MIT License](https://github.com/Heiheiaoo/magpie-agy-switcher/blob/main/LICENSE) at [Heiheiaoo/magpie-agy-switcher](https://github.com/Heiheiaoo/magpie-agy-switcher), with zero runtime dependencies and unminified source code for transparent inspection.
- **Acknowledgements & Inspiration**:
  - [Magpie](https://github.com/yetone/magpie) & [magpie-community/plugins](https://github.com/magpie-community/plugins): Page plugin architecture, theme token syncing, loopback service security pattern, and the official local `agy` CLI approach used by `agy-cli`.
  - [jlcodes99/cockpit-tools](https://github.com/jlcodes99/cockpit-tools): Quota card layout and group workflow inspiration, plus opt-in read-only local group migration compatibility.
  - [lbjlaq/Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager): Multi-account filtering/sorting/patrol workflow inspiration, universal JSON export compatibility, and opt-in read-only local store migration.
- All credited projects remain independent open-source projects under their respective licenses; this plugin is independently implemented and not affiliated with their maintainers.

## License

[MIT](./LICENSE)
