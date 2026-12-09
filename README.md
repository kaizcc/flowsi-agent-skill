# flowsi-agent-skill

让电脑上的 AI 助手（如 Claude Code）连接手机上的 flowsi 记账 App：读取账本做收支分析和复盘，把整理好的账单提交到手机的「待提交」，由你确认后入账。

> 测试阶段。需要带「AI 助手」功能的 flowsi 版本（「我的 › AI › AI 助手」里能看到「扫码连接」）。

## 安装

需要 Node 18 或更高。把仓库克隆到 Claude 的 skills 目录，文件夹名要用 `flowsi-assistant`：

```bash
git clone https://github.com/kaizcc/flowsi-agent-skill.git ~/.claude/skills/flowsi-assistant
```

依赖已经随仓库带上，不需要 `npm install`。更新：

```bash
git -C ~/.claude/skills/flowsi-assistant pull
```

## 使用

装好后在 Claude 里直接说「连接 flowsi 看看我的账本」即可，助手会按 [SKILL.md](SKILL.md) 的步骤操作。也可以自己运行脚本：

```bash
cd ~/.claude/skills/flowsi-assistant
node scripts/flowsi.js pair      # 出示二维码，等手机扫码
node scripts/flowsi.js status    # 看已配对的账本
node scripts/flowsi.js fetch     # 读取账本到 ~/.flowsi/data/
node scripts/flowsi.js submit --file batch.json [--wait]   # 提交账目到手机的「待提交」
node scripts/flowsi.js forget    # 清除这台电脑上的配对信息
```

配对：手机打开 flowsi，进「我的 › AI › AI 助手 › 扫码连接」，扫电脑屏幕上的二维码，选择给它哪个账本、可以读取多久、是否允许提交账目。一次配对对应一个账本；之后想换，在手机上点这个助手的「账本」一行即可，不用重新配对。

## 使用前请知道

- **只在信任的网络下使用。** 数据在局域网内传输，有签名但不加密，同一 Wi‑Fi 下的其他人有可能看到账目。
- **读到的账目会进入 AI 对话**，也就是会发送给你所用模型的服务商。
- **助手不能直接记账。** 它提交的账只进「待提交」，你在手机上确认后才入账；它不能改动或删除已有的账。
- 手机和电脑要在同一 Wi‑Fi，读取和提交时 flowsi 要开着并停在前台。
- 授权有期限（1 小时到 30 天），可以随时在手机「我的 › AI › AI 助手」里续期或撤销。
- 配对信息存在这台电脑的 `~/.flowsi/agent.json`，每台电脑各自配对。

## 常见问题

- **手机提示连不上电脑**：两台设备不在同一 Wi‑Fi，或电脑防火墙拦截了传入连接。macOS 第一次运行时会询问是否允许 node 接受连接，要点允许。公司、酒店的网络常常不让设备互访，换家里的网络再试。
- **`PHONE_UNREACHABLE`**：打开 flowsi 停在前台，确认「我的 › 同步账本」里的局域网同步开关已开。
- **`AGENT_EXPIRED`**：授权到期，在手机上点这个助手续期即可，不用重新扫码。
- **`LEDGER_CHANGED`**：你在手机上给助手换了账本，它按旧账本整理的账被拒收。让它重新读取后再整理。
- **`AGENT_READ_ONLY`**：在手机上点这个助手，打开「允许提交账目」。

## 目录

| 路径 | 内容 |
|---|---|
| `SKILL.md` | 给 AI 助手的操作步骤和约束 |
| `references/data-format.md` | 读取到的数据格式和统计口径 |
| `references/draft-format.md` | 提交账目的批次格式 |
| `scripts/flowsi.js` | 命令行脚本 |
| `scripts/lib.js` | 与 App 一致的签名和分帧 |
