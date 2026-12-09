# 通风控制器台架取证

设施运维员可以用本项目复核社区养老站和托育点的合成通风控制试次。台架从项目内的样本源码构建一个 Linux ELF 控制器和两个策略库。两种库在整个试次都已加载。试次记录包括实际选中的策略、风机占空比、来源制品及阶段，供验收和复查。站点、工况和阈值仅适用于台架。

## 运行环境

使用 Linux x86-64、Node.js 22.23.4、npm 10.9.9、GCC 12.2.0、GNU Binutils 2.40。项目使用 Node.js 内置模块。测试、构建、运行均可离线执行。当前用户需要能通过 Linux procfs 读取自己创建的直接子进程的映射和内存。工作目录和归档目录使用支持硬链接的本机文件系统。

```sh
npm run build
npm test
npm run acceptance
```

构建同时核对本项目解析的 ELF 标识和符号能与 GNU readelf 对应。每次采集在隔离的临时目录构建和运行项目内的样本，完成后清理。

## 操作

```sh
node src/cli.js inventory
node src/cli.js run --store work --id morning --site nursery --condition normal
node src/cli.js show --store work --id morning
node src/cli.js attest --store work --id morning
node src/cli.js list --store work
node src/cli.js coverage --store work --anchor morning
```

`run` 接收 `nursery` 与 `residence` 两种站点，工况为稳定进风 `normal`、入口冷风 `draft`、风道阻滞 `blocked`。启动阶段和工况稳定后的阶段各记录一次。采集会核对控制器进程身份、执行地址所在映射和函数入口字节。读数中的温度为 0.1 ℃，占空比为百分数。相同 ID 的归档只能提交一次。采集失败通过标准错误返回，试次可以更换 ID 或在无已归档记录时重试。

试次结论有 `accepted`（通过）、`expected-reserve`（该阻滞工况允许设备使用内置保底策略）和 `review`（待人工复查）。`show` 会核对归档摘要及证据内部一致性。摘要用于检测损坏。`attest` 使用当前台架制品复核历史记录中的映像、符号地址和字节。两种复核的输出各自保留明确的失败原因。

`compare --store DIR --baseline ID --candidate ID` 对同站点、同工况、同制品、同规则两次试次比较可观察差异。动态装载绝对地址用于查证，比较采用映像相对地址和制品身份。`list` 支持 `--after` 游标及 `--limit`。坏记录在列表中可见。`coverage` 基于参照试次的制品和规则版本归集两个站点的验收覆盖。待复查记录继续可见，即使同组另有通过记录。发现无法读取的记录或达到 `--cap` 扫描上限而还有未扫描数据时，覆盖结论为 `undetermined`。

程序的成功结果以 JSON 输出到标准输出，错误输出到标准错误。退出状态 64 表示参数错误，66 表示记录不存在，73 表示编号已占用，1 表示其他运行错误。通过和待复查均是成功完成并归档的业务结果。

## 双台交接演练

主控制器可以在不停风的情况下更换。普通单台验收即使各自通过，也无法回答交接窗口内是否始终有且仅有一个有效控制者。台架因此支持本地双台交接演练：同一轮试次中同时运行两个真实控制器进程（`primary` 旧台与 `standby` 备用台），两侧都加载相同制品、观察同一工况，并各自执行真正的策略、写出自己的验收帧。

```sh
node src/cli.js handover-run --store work --id change-1 --site residence --scenario orderly
node src/cli.js handover-show --store work --id change-1
node src/cli.js handover-list --store work
node src/cli.js handover-attest --store work --id change-1
```

`--scenario` 有三种本地实跑：

- `orderly`：旧台先在确认检查点释放（声明位清零），备用台随后确认接管，时间线上是 旧台控制 → 有序交接 → 备用台控制，结论为 `continuous`。
- `preempt`：备用台确认时旧台仍声明拥有控制权，产生两侧同时声明的 `overlap` 区间，结论为 `inconclusive`（`overlapping-claim`）。
- `early`：旧台在备用台确认前就释放风机并退出，留下明确无人控制的 `gap` 区间，并单独记录 `EARLY_EXIT`，结论为 `inconclusive`（`early-exit`）。

每个检查点的帧新增一个控制声明位（flags 第 3 位），仍通过 `/proc/mem` 现场读取并核对映射与入口字节。台架用单一单调时钟记录两侧每次 HOLD 到达时刻，按时间戳（而非记录完成先后）合并出共享时间线：较晚写完记录的一方不会因此被当作有效接班者。时间线把每个区间标成 `controlled`（唯一控制者）、`overlap`（两侧同时声明）、`gap`（明确无人控制且由进程退出造成）或 `transition`（两侧仍在场时释放到确认的有序边界）。

只要任一侧缺失会改变连续性判断的事实——缺少确认检查点、备用台最终未声明、进程未干净退出、帧或映像被篡改、两侧所见制品不一致——分析直接报 `EVIDENCE` 错误，而不会给出连续接班结论。重叠声明、明确无人控制、确认前退出三类情形各自有独立证据码，可在同一案卷中同时出现并相互区分。

交接案卷以独立的 `vent-trace/handover-1` 模式密封为 `*.handover.json`，与单台试次的 `*.json` 共存于同一存储目录但互不干扰：单台的 `list`、`show`、`coverage` 看不到交接案卷，交接案卷用 `handover-*` 命令查询。`handover-attest` 用当前台架制品逐帧复核两侧的映像、符号地址和字节。演练结束后两个控制器进程都必须干净退出（退出码 0），台架在失败路径也会回收残留进程。原有的单台运行、查案与复核方式保持不变。
