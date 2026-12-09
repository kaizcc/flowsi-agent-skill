# 数据文件格式与统计口径

`fetch` 写出的文件是一个 JSON 对象：

```text
{ fetchedAt, filter, overview, transactions: [...], links: [...] }
```

值为空的字段会被省略，读的时候一律当作可能不存在。

## overview

| 字段 | 内容 |
|---|---|
| `ledger` | `id`、`name`、`baseCurrency`（本位币）、`monthStartDay`（账本的月从几号开始，缺省为 1）、`budget`（`{amount, period}` 或 null） |
| `accounts` | 资金账户：`id`、`name`、`type`、`currency`、`balance`（**该账户自己币种**的当前余额）、`includeInNetWorth`、`interestRate`（年利率，小数）、`archived` |
| `assets` | 资产：`currentValue`（资产自己币种的当前价值）、`quantity` 与 `lastPrice`（按数量计价的持仓）、`quoteSymbol`、`purchasePrice`、`soldAt`（有值表示已卖出）、`custodianAccountId` |
| `liabilities` | 负债：`type`（`credit_card` 为信用卡）、`currentBalance`（当前欠款）、`creditLimit`、`interestRate`（年利率，小数）、`monthlyPayment`、`termMonths`、`statementDay`、`dueDay` |
| `categories` | `id`、`name`、`type`（expense / income）、`parentId` |
| `tags` | `id`、`name` |
| `subscriptions` | 订阅和周期计划：`amount`、`currency`、`cycle`、`nextBillingDate`、`status`（active / paused / cancelled）、`mode` |
| `exchangeRates` | `base`、`quote`、`rate`、`date`，用于把外币余额折成本位币 |
| `transactions` | 账本里流水的 `count`、`firstDate`、`lastDate`（不受 `--from/--to` 影响） |

## transactions

按日期升序。每笔：

| 字段 | 内容 |
|---|---|
| `type` | `expense` 支出、`income` 收入、`transfer` 转账、`loan_payment` 还款、`loan_drawdown` 借款到账、`asset_purchase` / `asset_sale` 买卖资产、`asset_adjustment` / `loan_adjustment` 余额校正 |
| `date`、`time` | `YYYY-MM-DD`、`HH:mm`（没记时间时省略） |
| `amount` | **本位币**金额，恒为正。所有统计用它 |
| `currency`、`originalAmount`、`exchangeRate` | 外币交易的原币种、原金额和当时汇率（省略表示就是本位币） |
| `categoryId` | 对应 `overview.categories` |
| `fromAccountId` / `fromLoanId` / `fromAssetId` | 钱从哪来（用信用卡付款时是 `fromLoanId`） |
| `toAccountId` / `toLoanId` / `toAssetId` | 钱到哪去 |
| `merchant`、`note`、`tagIds` | 商家、备注、标签 |
| `source` | 省略为手动；`subscription` 自动扣款、`import` 导入、`ai`、`shortcut`、`reimbursement`、`refund`、`investment`（买卖持仓的现金腿）、`adjustment` |
| `reimburseAmount`、`reimbursePayer` | 这笔支出里别人会还的部分（本位币）和谁还 |
| `discountAmount` | 比原价少付的金额（原币种），仅供参考，`amount` 已是实付 |

## links

交易之间的关联：`kind`、`sourceTxId`（原支出）、`targetTxId`、`amount`。

- `refund`：`targetTxId` 是退款那笔，`amount` 是冲掉原支出的金额。
- `reimburse_receipt`：`targetTxId` 是收到的报销款。
- `reimburse_shortfall`：没报下来、自己承担的差额。

## 统计口径

算「花了多少、赚了多少」时：

1. **只算 `expense` 和 `income`。** 转账、还款、借款、买卖资产、余额校正都不是收支。用信用卡消费在刷卡那天已经是支出，之后的还款不要再算一次。
2. **支出的个人部分 = `amount` − `reimburseAmount` − 这笔支出的退款合计**（`links` 里 `kind = refund` 且 `sourceTxId` 是它的 `amount` 之和）。
3. **退款和报销款不算收入。** 作为 `refund` 或 `reimburse_receipt` 的 `targetTxId` 出现的 income，从收入里去掉。
4. **按月汇总用账本的月。** `monthStartDay` 为 N（2–28）时，一个月从 N 号到下月 N−1 号，以结束所在的月份命名；缺省按自然月。
5. **净资产** = 账户余额 + 资产价值 − 负债欠款，只算 `includeInNetWorth` 为 true 且未卖出的，各自先按 `exchangeRates` 折成本位币。按数量计价的持仓，价值取 `quantity × lastPrice`。汇率表缺某个币种时要说明没算进去，不要当作 1。

App 里个别负债可以设成「计入收支」（借款到账算收入、还款算支出），这个开关不在导出数据里。所以按上面口径算出的收支，可能和 App 首页显示的略有出入；遇到差异时向用户说明这一点。
