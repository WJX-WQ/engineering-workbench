# 数据库与 REST API 设计（先于业务实现）

完整可执行数据库定义：[server/src/schema.sql](../server/src/schema.sql)。本文件为前后端共同接口契约。

## 统一约定

- 基础路径 `/api`；JSON 接口。成功返回对象本身；失败 `{error: string, details?: unknown}`。
- 金额一律为安全整数，单位分，范围 1–9,000,000,000,000；前端用十进制字符串精确转分，拒绝三位小数。
- ID 为正整数。日期 `YYYY-MM-DD`，必须是真实日期；created_at 使用 UTC ISO 时间。
- 业务日默认使用 `Asia/Shanghai`；`GET /api/dashboard?today=YYYY-MM-DD` 可复现提醒。服务器端启动时支持 `BUSINESS_TIME_ZONE`。
- 无鉴权，单用户、本地使用；默认仅监听 127.0.0.1。前端 fetch，开发环境 Vite 代理 `/api`、`/uploads`。
- POST 返回 201，GET/PUT 返回 200，DELETE 返回 204；400 参数/关联错误，404 不存在，409 唯一性/被引用冲突，413 上传超限，415 上传类型不支持，500 未知错误。
- 列表接口返回 `{items, total}`；流水另有 `summary: {income, expense, balance}`。流水支持 `page`（默认 1）、`page_size`（默认 50，最大 100）；汇总与分页无关。材料报价列表另有 `summary: {supplier_count, material_count}`，使用 `limit` / `offset` 分页，详见下文。
- 列表所有金额保持分。所有写入均使用参数化 SQL；有关联的写操作使用 SQLite 事务。

## 数据结构

### projects
`id, name, location, status(active/completed), note, created_at`。

### suppliers
`id, name, category, contact, phone, address, tax_no, bank_account, status(active/paused), note, is_favorite(0/1), created_at`。
category 多标签用英文逗号分隔。列表及详情返回 `purchase_total, paid_total, payable_balance`。

### material_prices
`id, supplier_id, material_name, category, specification, brand, unit, unit_price, quote_date, tax_status, notes, created_at, updated_at`；响应另带实时关联的 `supplier_name`。

- 创建/完整修改必填：`supplier_id`（已存在材料商）、`material_name`（1–160 字符）、`unit`（1–40 字符）、`unit_price`（正整数分）、`quote_date`（真实 `YYYY-MM-DD`）。报价单价上限为 9,000,000,000,000 分；界面输入和展示为元，最多两位小数，精确转换为分提交。
- `category`（材料类别，最长 120）、`specification`（规格型号，最长 160）、`brand`（品牌，最长 120）、`notes`（备注，最长 10,000）可省略，默认空字符串；文本内容去除首尾空白。
- `tax_status`：`included` = 含税，`excluded` = 未税，`unspecified` = 未注明；省略时默认 `unspecified`。税价口径作为报价条件保存，不自动换算税额或计价单位。
- `id`、UTC ISO 格式的 `created_at` / `updated_at` 由服务端生成；修改保留创建时间并更新修改时间。`supplier_name` 不作为写入字段。未知字段返回 400。
- 报价只记录询价资料，不产生合同、付款节点或流水，不改变采购、已付、应付及其他财务余额。

### contracts
`id, number, name, type(construction/procurement/subcontract/lease), counterparty, party_a, party_b, amount, sign_date, start_date, end_date, status(active/completed/terminated), project_id, supplier_id?, attachment_url?, note, created_at`。
供应商关联通常用于采购合同。列表附带 `project_name, supplier_name`。

### contract_payments
`id, contract_id, name, direction(receivable/payable), amount, planned_date, actual_date?, status(pending/paid/received/overdue), created_at`。
响应额外包含 `settled_amount, remaining_amount`。计划不能小于已入账金额。已关联流水后，不允许修改节点合同和收付方向。

### transactions
`id, date, type(income/expense), amount, category(工程款/材料款/人工费/办公费/其他), project_id, contract_id?, supplier_id?, payment_id?, counterparty, note, voucher_url?, created_at`。
响应附带 `project_name, contract_name, supplier_name, payment_name`。

## API 接口清单

| 方法 | 路径 | 参数/请求体 | 响应/用途 |
|---|---|---|---|
| GET | /health | 无 | `{ok:true}` |
| GET | /dashboard | today? | `{today, month, summary, recent_transactions, reminders:{expiring,payable,receivable}, suppliers}` |
| GET | /projects | 无 | `{items,total}` |
| POST | /projects | name, location?, status?, note? | 新建项目 |
| PUT | /projects/:id | 同创建，完整对象 | 修改项目 |
| DELETE | /projects/:id | 无 | 删除未引用项目 |
| GET | /projects/:id/ledger | month?, category?, page?, page_size? | `{project,items,total,summary}` 项目账本 |
| GET | /transactions | project_id?, contract_id?, supplier_id?, payment_id?, category?, month(YYYY-MM)?, type?, page?, page_size? | 流水列表、全量过滤汇总 |
| GET | /transactions/:id | 无 | 单条流水 |
| POST | /transactions | date, type, amount, category, project_id, contract_id?, supplier_id?, payment_id?, counterparty?, note?, voucher_url? | 新建流水并重算节点 |
| PUT | /transactions/:id | 同创建，完整对象 | 修改流水并重算新旧节点 |
| DELETE | /transactions/:id | 无 | 删除流水并重算节点 |
| GET | /contracts | q?, type?, status?, project_id?, supplier_id? | `{items,total}` |
| POST | /contracts | number,name,type,counterparty,party_a?,party_b?,amount,sign_date,start_date,end_date,status?,project_id,supplier_id?,attachment_url?,note? | 新建合同 |
| GET | /contracts/:id | 无 | `{...contract, summary, payments, transactions}` |
| PUT | /contracts/:id | 同创建，完整对象 | 修改合同，已入账的项目/材料商关联不可改为不一致值 |
| DELETE | /contracts/:id | 无 | 有流水拒绝；无流水时一并删除节点 |
| POST | /contracts/:id/payments | name?, direction, amount, planned_date | 新增节点 |
| PUT | /payments/:id | name?, direction, amount, planned_date | 修改节点 |
| DELETE | /payments/:id | 无 | 删除无流水节点 |
| GET | /suppliers | q?(名称/品类), category?, status?, favorite?(1/0) | `{items,total}`，附带应付汇总 |
| POST | /suppliers | name,category?,contact?,phone?,address?,tax_no?,bank_account?,status?,note?,is_favorite? | 新建材料商 |
| GET | /suppliers/:id | 无 | `{...supplier, summary:{purchase_total,paid_total,payable_balance}, contracts, transactions}` |
| PUT | /suppliers/:id | 同创建，完整对象 | 修改材料商 |
| DELETE | /suppliers/:id | 无 | 有合同/流水/材料报价引用时返回 409 |
| GET | /material-prices | q?, supplier_id?, category?, specification?, brand?, unit?, tax_status?, date_from?, date_to?, price_min?, price_max?, latest?, sort?, limit?, offset? | `{items,total,summary:{supplier_count,material_count}}`；筛选和统计口径见下文 |
| POST | /material-prices | supplier_id, material_name, unit, unit_price, quote_date；category?, specification?, brand?, tax_status?, notes? | 201，含 supplier_name 的新报价 |
| PUT | /material-prices/:id | 同创建，完整对象 | 200，修改后的报价 |
| DELETE | /material-prices/:id | 无 | 204，删除单条报价 |
| GET | /material-prices/:id/history | 无；不接受查询参数 | `{items,total}`，同签名的现存历史报价，包含当前记录 |
| POST | /uploads | multipart/form-data：file，kind(voucher/contract) | `{url, original_name}` |

静态文件：`GET /uploads/:generated-name`；生产环境同一 Express 服务提供构建后的 SPA，前端路由回退 index.html。

## 汇总与联动口径

### 流水
`income = SUM(type=income)`；`expense = SUM(type=expense)`；`balance = income-expense`。按日期降序、ID 降序。首页本月指标覆盖当前业务月所有流水，最近记录取前 5 条。

### 合同
详情 `summary = {received, paid, receivable_total, payable_total, receivable_balance, payable_balance}`。
- received / paid 从关联合同的全部流水汇总，与是否关联节点无关。
- 某方向有节点时，以该方向节点合计为计划总额；两方向均无节点时，施工合同默认应收合同额，其他合同默认应付合同额。
- 余额 = 对应计划总额 - 对应已收/已付，可为负（超收/预付），不截断为零。
- 流水关联合同时，其项目必须与合同相同；合同有材料商时自动补齐流水材料商，若显式传不同材料商则拒绝。
- 流水关联节点时自动补齐合同，校验节点方向与流水收支相符，不允许超过该节点未结金额；允许多次部分收付。
- 节点 settled_amount 为所有关联流水合计。结清时实际日期为最后一笔流水日期，状态为 paid / received；未结清实际日期为空，若已过计划日则为 overdue，否则 pending。
- status / actual_date 是派生字段，不接受客户端直接修改；API 读取时实时推导逾期，写流水时同步持久化结清结果。
- 已关联流水的合同不允许修改项目/材料商关联（除相同值），避免历史归属被静默改变。

### 材料商
- purchase_total = 所有关联采购合同金额之和；履行状态变化不自动冲销已签采购义务，终止后结算请明确调整合同金额。
- paid_total = 关联该材料商的支出 - 收入（退款）。同时关联合同和材料商时按 COALESCE(supplier_id, contract.supplier_id) 归属，只统计一次。
- payable_balance = purchase_total - paid_total；负值代表预付。未关联合同但关联材料商的支出也计入已付。
- 合作记录查询直接关联和经合同间接关联的流水。

### 材料报价查询、最新与历史

- `q` 去除首尾空白，最长 200 字符；对材料名称 `material_name`、材料类别 `category`、规格 `specification`、品牌 `brand`、备注 `notes`、材料商名称和联系人做字面子串搜索。ASCII 大小写不敏感，`%` / `_` 按普通字符处理，不是通配符。
- 高级筛选可叠加：`supplier_id` 为正整数精确匹配；`category` / `specification` / `brand` / `unit` 去除首尾空白后精确匹配，长度上限与写入字段相同；`tax_status` 精确匹配上述三态。未使用的筛选项应省略，不传空的精确匹配字符串。
- `date_from` / `date_to` 为真实日期，按报价日期包含两端；起始日期不能晚于结束日期。`price_min` / `price_max` 为非负整数分，包含上下界，可传 0，上限同报价单价；最低价格不能高于最高价格。界面的价格范围按元输入，提交前精确转分。
- 不传 `latest` 时显示全部匹配报价；`latest=1` 时先在全表按完整签名分组并取最新，再应用 `q` 及材料商、分类、规格、品牌、单位、税价、日期、价格等全部筛选。即使最新记录不符合筛选，也不会回溯到该组旧报价；不接受 `latest=0` 或 `true`。
- 最新/历史共用签名：`supplier_id + material_name + specification + brand + unit + tax_status`。材料类别 `category`、备注和价格不属于签名。每组按 `quote_date DESC, id DESC` 选最新，同日以较大 ID 优先；历史接口按该签名返回全部现存记录，含所选记录，亦按日期和 ID 降序排列，不跨材料商、规格、品牌、单位或税价口径合并。
- `sort` 支持 `quote_date_desc`（默认）、`price_asc`、`price_desc`、`material_asc`；除日期排序外，主排序相同的记录继续按报价日期、ID 降序排列。
- `limit` 默认 50、最大 200，为正整数；`offset` 默认 0，为非负安全整数。`items` 只含当前页，`total` 是完成最新选择及全部筛选后的记录总数。`summary.supplier_count` 为这些记录的不同材料商数，`summary.material_count` 按 `material_name + specification + brand + unit` 去重，均独立于分页；不因材料商、分类或税价口径不同而重复统计同一种材料。
- 不存在的报价返回 404，写入不存在的材料商返回 400。已有报价的材料商删除返回 409，错误为“材料商已有报价记录，无法删除”；报价引用不会随删除材料商被级联清除。

### 数据库增量升级

应用打开数据库时幂等执行新增的 `material_prices` 表及索引定义，已有业务表、合同节点、流水和财务视图保持原有口径。当前 schema 为 v2，仅在 `user_version < 2` 时提升版本，不降低更高版本；重复启动不重复建表，也不导入示例或改动财务余额。

### 提醒
仅 `active` 合同参与：
- expiring：today ≤ end_date ≤ today+30 天。
- payable：remaining_amount > 0 且 planned_date ≤ today+7 天，包含历史逾期。
- receivable：remaining_amount > 0 且 planned_date ≤ today+7 天，包含历史逾期；planned_date < today 标红。
- 提醒项含 contract_id, contract_name, counterparty, amount（节点剩余待结金额/合同额）, date, status；节点额外含 payment_id, project_id, supplier_id, direction。
- 首页付款节点点击“去记账”，打开预填 expense、合同、项目、材料商、payment_id 和 remaining_amount 的记账页；合同名称进入详情。

## 上传

单文件最多 10 MB。凭证支持 PNG/JPEG/WebP，合同支持 PNG/JPEG/WebP/PDF；校验扩展名、MIME 和文件签名，随机文件名落盘。拒绝 SVG/HTML/可执行文件，URL 仅接受本服务生成的 `/uploads/<uuid>.<ext>`。上传目录与 SQLite 文件分别备份。MVP 不自动清理未引用上传，避免误删历史凭证。

## 示例

新建支出：
```json
{"date":"2026-12-02","type":"expense","amount":125050,"category":"材料款","project_id":1,"contract_id":2,"supplier_id":1,"payment_id":3,"counterparty":"示例钢材商","note":"首批材料款","voucher_url":null}
```

错误：`{"error":"该付款节点剩余金额不足"}`。
