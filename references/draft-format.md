# 提交账目的批次格式

`submit` 提交的是一个 JSON 文件，手机收到后放进「待提交」，用户确认后才入账。所以宁可留空让用户补，也不要编。

## 文件结构

```json
{
  "format": "flowsi-record-batch",
  "version": 1,
  "source": "ai-statement",
  "batchId": "cmb-statement-2026-11",
  "ledgerId": "从数据文件 overview.ledger.id 原样复制",
  "entries": [ { "type": "transaction", "...": "..." } ]
}
```

| 字段 | 规则 |
|---|---|
| `format` | 固定 `flowsi-record-batch` |
| `source` | `ai-statement`（账单）、`ai-pdf`（文档）、`ai-chat`（用户口述）之一 |
| `batchId` | **必填**。1–64 个字符，只能用字母、数字、`.`、`_`、`-`。同一份输入要用同一个 ID（如 `cmb-statement-2026-11`），手机靠它去重；重试时不要改 |
| `ledgerId` | **必填**。这批账是按哪个账本整理的：从你读取的数据文件里原样复制 `overview.ledger.id`。用户在手机上换了账本后，按旧账本整理的批次会被拒收（`LEDGER_CHANGED`），这是为了不让账进错账本 |
| `entries` | 1–500 条，**每条都必须是 `"type": "transaction"`**。超过 500 条拆成几个文件，各用不同的 `batchId` |

不要写 `ledgerName`。账目只会进入 `ledgerId` 指的那个账本，而且只有它仍是手机上授权给你的账本时才会被接收。

## 每条交易

```json
{
  "tempId": "1", "type": "transaction",
  "entryType": "expense",
  "date": "2026-11-20", "time": "12:30",
  "amount": 38, "currency": "CNY",
  "category": "餐饮",
  "fromAccount": "招商银行", "toAccount": null,
  "merchant": "麦当劳", "note": "午饭",
  "confidence": 0.9, "needsReview": []
}
```

| 字段 | 规则 |
|---|---|
| `tempId` | 批次内**唯一**的短标识（如行号），重复会被整批拒绝。重试时保持不变 |
| `entryType` | 只能是 `expense`、`income`、`transfer` |
| `date` | 必填，`YYYY-MM-DD`。无效的整条会被跳过 |
| `time` | 可选，`HH:mm`。原始材料里没有就不写 |
| `amount` | 必填，**恒为正数**，方向只由 `entryType` 表达。≤ 0 的整条会被跳过 |
| `currency` | 可选，ISO 代码。不写表示账本本位币（`overview.ledger.baseCurrency`） |
| `category` | 分类**名称**，用 `overview.categories` 里真实存在的名字。没有合适的就不写 |
| `fromAccount` | 钱从哪出：`overview.accounts` 或 `overview.liabilities`（信用卡）里的**名称**。支出和转账用 |
| `toAccount` | 钱到哪去：`overview.accounts` 里的**名称**。收入和转账用 |
| `merchant`、`note` | 商家和备注，取自原始材料 |
| `needsReview` | 拿不准的字段名数组，取值：`amount`、`category`、`expenseSource`（付款账户）、`incomeTarget`（收款账户）、`transferSource`、`transferTarget` |
| `confidence` | 可选，0–1 |

可选（仅支出）：

- 替别人垫付、之后会报销的：`"reimbursable": true`，可再给 `"reimbursePayer"`（谁报销）和 `"reimburseAmount"`（只报一部分时的金额）。
- 比原价少付的优惠：`"discountAmount"`（原币种金额）。`amount` 仍填实付。

**条目里不要输出任何 ID。** 账户、卡、分类一律写名称，手机按名称匹配。唯一的 ID 是文件顶层的 `ledgerId`。

## 最重要的规则：什么算 transfer

`transfer` 只用于**两端都是账本里已有账户**的内部互转（如「招行储蓄卡 → 支付宝」）。

银行账单里大多数"转账"其实是和外部对手方的往来：转给某人、转到券商、别人转进来。对手方不在账本里，**不要**标成 `transfer`（缺一侧账户，用户没法确认）。改用方向：

- 钱从我的账户流给外部 → `expense`，`fromAccount` 写我的账户。
- 钱从外部流进我的账户 → `income`，`toAccount` 写我的账户。

判断依据：对手方的名字不在 `overview.accounts` 和 `overview.liabilities` 里，就是外部。

信用卡还款是例外的一种内部往来，但它不是 `transfer` 能表达的（一端是负债）。遇到还款记录**不要提交**，在给用户的说明里列出来，请他在 App 里用「还款」记。

## 手机会替你做的事

- **分类规则优先。** 用户在 App 里给商家定过规则的，以规则为准，会覆盖你写的分类。
- **按名称匹配账户。** 匹配不上或有歧义的，自动标成待补全，不会猜。
- **标出疑似重复。** 同一天、同金额、同方向的账如果账本里已经有了，会标成"可能已经记过"，由用户决定留哪笔。所以即使不确定用户记没记过，也照实提交，不要自己去重删掉。
- **去重整个批次。** 同一个 `batchId` 只收一次。

## 提交前自查

1. 每条的金额、日期、商家都能在原始材料里找到。
2. 账户名和分类名都来自刚 `fetch` 的数据，不是凭印象写的；顶层 `ledgerId` 就是那份数据的 `overview.ledger.id`。
3. 没有信用卡还款、没有内部互转被写成支出加收入两笔。
4. 一份账单里同一笔钱没有出现两次（比如消费和它的"交易成功"通知）。
5. 告诉过用户这批的笔数、时间范围和合计金额，并得到同意。
