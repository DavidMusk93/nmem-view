use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::Path;

/// Seeds a standalone nmem-edge schema v6 SQLite database with realistic,
/// nmem-lint-compliant memories, ASCII graphs, LaTeX formulas, tables, tags,
/// and multi-hop evolution chains for local demos and automated tests.
pub fn seed_demo_db(path: &Path, force: bool) -> Result<()> {
    if path.exists() {
        if force {
            std::fs::remove_file(path)?;
        } else {
            anyhow::bail!(
                "database already exists at {} (pass --force to overwrite)",
                path.display()
            );
        }
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let conn =
        Connection::open(path).with_context(|| format!("failed to create {}", path.display()))?;
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA user_version = 6;

        CREATE TABLE store_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) STRICT;
        INSERT INTO store_metadata(key, value) VALUES
            ('store_generation', '12'),
            ('process_generation', '1'),
            ('admitted', '1');

        CREATE TABLE canonical_objects (
            edge_id TEXT PRIMARY KEY,
            space_id TEXT NOT NULL,
            object_type TEXT NOT NULL,
            canonical_json TEXT NOT NULL,
            canonical_digest TEXT NOT NULL CHECK(length(canonical_digest) = 64),
            origin TEXT NOT NULL CHECK(origin IN ('local', 'remote')),
            generation INTEGER NOT NULL CHECK(generation >= 0),
            recorded_at_unix_ms INTEGER,
            event_start TEXT,
            created_at_unix_ms INTEGER NOT NULL,
            updated_at_unix_ms INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE remote_aliases (
            remote_identity TEXT NOT NULL,
            object_type TEXT NOT NULL,
            remote_id TEXT NOT NULL,
            edge_id TEXT NOT NULL REFERENCES canonical_objects(edge_id),
            assigned_generation INTEGER NOT NULL,
            PRIMARY KEY(remote_identity, object_type, remote_id),
            UNIQUE(remote_identity, edge_id)
        ) STRICT;

        CREATE TABLE relationships (
            relationship_id TEXT PRIMARY KEY,
            remote_identity TEXT NOT NULL,
            remote_id TEXT,
            from_edge_id TEXT NOT NULL,
            to_edge_id TEXT NOT NULL,
            relation_type TEXT NOT NULL,
            canonical_json TEXT NOT NULL,
            canonical_digest TEXT NOT NULL CHECK(length(canonical_digest) = 64),
            generation INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE object_labels (
            edge_id TEXT NOT NULL REFERENCES canonical_objects(edge_id) ON DELETE CASCADE,
            label TEXT NOT NULL,
            PRIMARY KEY(edge_id, label)
        ) STRICT;

        CREATE TABLE tombstones (
            edge_id TEXT PRIMARY KEY REFERENCES canonical_objects(edge_id),
            causal_operation_id TEXT NOT NULL,
            deletion_generation INTEGER NOT NULL,
            base_digest TEXT NOT NULL CHECK(length(base_digest) = 64),
            first_absence_snapshot TEXT,
            second_absence_snapshot TEXT,
            base_advanced INTEGER NOT NULL DEFAULT 0 CHECK(base_advanced IN (0, 1)),
            retention_until_unix_ms INTEGER NOT NULL
        ) STRICT;
        ",
    )?;

    let now = crate::edge_db::unix_ms_now();
    let day = 86_400_000i64;

    let mem1_content = r#"# nmem-edge 本地优先存储与异步远端收敛架构

## 一句话结论

`nmem-edge` 以本地 SQLite WAL 作为唯一写入权威，通过 outbox 与代际栅栏（fencing generation）异步收敛至远端 owner，避免网络抖动阻塞客户端关键路径。

## 背景与范围

| 维度 | 说明 |
| --- | --- |
| 覆盖范围 | MCP Streamable HTTP 接入层、本地 SQLite Store、远端增量同步器 |
| 排除范围 | 客户端 UI 渲染与多租户鉴权（由独立项目 `nmem-view` 承接） |
| 核心约束 | 所有记忆内容不可变，变更只能通过新增记忆与语义关系表达 |

## 架构图

```text
[MCP Client] -> [Axum Gateway] -> [Local SQLite WAL]
                                        |
                                        v
                                 [Outbox Queue]
                                        |
                                        v
[Remote Owner] <- [Sync Worker] <- [Generation Fence]
```

## 关键指标口径

| metric | definition | unit/clock | numerator | denominator | aggregation | population/window | missing/dedup | boundary |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| local write p99 | 本地事务提交延迟第 99 分位 | ms; monotonic wall | N/A: quantile | N/A: quantile | p99 | 全部本地写入; 10m | 排除取消请求 | 不含远端同步耗时 |

同步收敛延迟估算公式：

$$T_{\text{converge}} = T_{\text{wal\_commit}} + T_{\text{poll\_interval}} + \frac{N_{\text{outbox}}}{R_{\text{remote\_rps}}}$$

## 证据

| 证据项 | 结果 | 结论 |
| --- | --- | --- |
| WAL 并发读测试 | 4 并发读 + 1 写入零 `SQLITE_BUSY` | 本地读写隔离成立 |
| 断网写入回放 | 断网期间写入 200 条，恢复后 100% 收敛 | 离线可用性成立 |

## 不变量与边界

| 不变量 | 约束说明 |
| --- | --- |
| 内容不可变 | 既有 `canonical_objects` 不因知识演进而覆写 |
| 单写者栅栏 | `process_generation` 防止双进程并发写冲突 |

## 替代方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 直连远端同步写 | 拒绝 | 尾延迟受公网抖动影响，容易触发客户端 60s 超时 |
| 定时全量导出 | 拒绝 | 写放大高，无法感知单条记忆级变更 |

## 影响与风险

| 风险项 | 现状与缓解 |
| --- | --- |
| WAL 文件膨胀 | 定期执行 `PRAGMA wal_checkpoint(PASSIVE)` |
| 远端冲突 | 进入 `conflicts` 表等待人审裁决 |

## 验证与复核

| 状态 | 检查项 | 结果 |
| --- | --- | --- |
| passed | `cargo test --offline` | 全部通过 |
| passed | 断网恢复收敛 | 零丢失、零重复 |

## 剩余未知与演进条件

| 未知项 | 演进条件 |
| --- | --- |
| 超大库（>100k 记忆）FTS5 耗时 | 实测 p99 超过 80ms 时新增 successor 记忆 |

## 后续动作

1. 为只读展示层建立独立项目 `nmem-view`，直接绑定 `store.sqlite3` 并通过触发器推送更新。
2. 持续观测 `store_generation` 与 `remote_converged_generation` 的差值。
"#;

    let mem2_content = r#"# nmem-edge 60秒超时归因：请求路径同步 touch 阻塞关键路径

## 一句话结论

MCP `tools/list` 在 60 秒边界偶发超时，根因是会话活跃度 `touch` 在请求关键路径上同步执行 SQLite 写事务，与后台同步写入竞争锁。

## 背景与范围

| 维度 | 说明 |
| --- | --- |
| 故障现象 | 偶发 `list tools failed (deadline exceeded)` |
| 影响范围 | 长连接复用期间的 `tools/list` 与 `memory_search` |

## 归因图

```text
[Client tools/list] -> [Session Middleware] -> [Sync SQLite Touch]
                                                      |
                                                      v
[Sync Worker Commit] --------------------> [SQLite Write Lock Wait]
                                                      |
                                                      v
                                            [60s Deadline Exceeded]
```

## 方案图

```text
[Client tools/list] -> [Session Middleware] -> [Bounded Async Channel]
                                                      |
                                                      v
                                            [Background Batch Touch]
```

## 证据

| 证据项 | 观测结果 | 结论 |
| --- | --- | --- |
| 阶段耗时埋点 | `store_touch` 占总耗时 $94.2\%$ | 锁定为唯一长耗时阶段 |
| 异步化后复测 | `tools/list` p99 降至 3.4ms | 修复生效 |

```rust
// 将会话活跃度更新剥离出请求关键路径
pub fn enqueue_touch(&self, session_id: String) {
    let _ = self.touch_tx.try_send(session_id);
}
```

## 不变量与边界

| 不变量 | 约束 |
| --- | --- |
| 有界队列 | 队列满时丢弃冗余 touch，绝不反压读请求 |

## 替代方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 调大 `busy_timeout` | 拒绝 | 只会拉长排队，无法消除写锁竞争 |

## 影响与风险

| 风险 | 缓解措施 |
| --- | --- |
| 队列积压 | 暴露 `touch_pending` 指标持续监控 |

## 验证与复核

| 状态 | 检查项 | 结果 |
| --- | --- | --- |
| passed | 压测 500 QPS + 后台写入 | 零超时 |
| unknown | 跨周长期尾延迟 | 需持续观测真实会话 |

## 剩余未知与演进条件

| 未知 | 演进条件 |
| --- | --- |
| 是否存在其他隐性写锁路径 | 再次出现 >5s 样本时记录新归因记忆 |

## 后续动作

1. 观察 `touch_pending` 与 `blocking_queue` 指标一周。
"#;

    let mem3_content = r#"# nmem-view 独立展示层设计：绑定 Edge DB 触发器推送与 TTL 分享

## 一句话结论

`nmem-view` 作为独立 Rust + React 单二进制项目，直接绑定 `nmem-edge` 的 SQLite 数据库，通过非侵入式 SQLite 触发器实时推送 SSE 更新，并提供 TOTP 登录与带 TTL 的只读分享。

## 背景与范围

| 维度 | 说明 |
| --- | --- |
| 定位 | 面向人类阅读与知识图谱探索的只读展示层 |
| 绑定方式 | 环境变量 `NMEM_VIEW_DB_PATH` 指向 `store.sqlite3` |
| 状态隔离 | 登录会话与 TTL 分享存入独立 `nmem-view-state.sqlite3` |

## 设计图

```text
[nmem-edge Writer] -> [store.sqlite3 + Triggers] -> [nmem_view_events]
                                                            |
                                                            v
[Browser SPA] <-- SSE Push <-- [Axum Server] <-- [WAL FS Watcher]
     |
     +--> [TOTP Auth Gate]
     |
     +--> [TTL Share Link /s/:token]
```

## 证据

| 证据项 | 结果 | 结论 |
| --- | --- | --- |
| 触发器写入开销 | 单次写入增加 < 0.05ms | 对 `nmem-edge` 无感知 |
| 不可变原则 | UI 不提供覆写入口，高亮演进链 | 与 `nmem-protocol` 一致 |

## 不变量与边界

| 不变量 | 说明 |
| --- | --- |
| 零个人信息 | 域名、密钥、路径全部通过环境变量或配置文件注入 |
| 只读语义 | `nmem-view` 绝不修改 `canonical_objects` 与 `relationships` |

## 替代方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 嵌入 `nmem-edge` 主进程 | 拒绝 | 鉴权与前端迭代不应耦合同步守护进程 |
| 轮询全表刷新 | 拒绝 | 延迟高且浪费 I/O；触发器 + WAL 监听更轻量 |

## 影响与风险

| 风险 | 缓解 |
| --- | --- |
| 只读挂载场景无法建触发器 | 自动降级为 `store_generation` 监听模式 |
| 分享链接泄露 | 强制设定 TTL，支持随时撤销 |

## 验证与复核

| 状态 | 检查项 | 结果 |
| --- | --- | --- |
| passed | 触发器写入 -> SSE 推送延迟 < 100ms | 实时更新生效 |
| passed | TOTP 验证与重放防护 | 安全边界完整 |

## 关联

| 关系 | 目标记忆 | 说明 |
| --- | --- | --- |
| EVOLVES | `mem_edge_arch_v1` | 在本地优先存储之上扩展独立可视化展示层 |

## 剩余未知与演进条件

| 未知 | 演进条件 |
| --- | --- |
| 多节点联邦视图 | 若未来需要跨多个 `nmem-edge` 实例聚合，则新建演进记忆 |

## 后续动作

1. 部署 `nmem-view` 并通过 `nmem-view init-otp` 绑定个人认证器。
2. 针对复杂归因图持续增强 ASCII Graph 交互体验。
"#;

    let mem4_content = r#"# nmem-lint 结构化记忆校验规则（初代基线）

## 一句话结论

初代 `nmem-lint` 通过 `pulldown-cmark` AST 校验必填中文小节与 ASCII 图表，阻断非结构化草稿写入记忆库。

## 证据

| 规则码 | 说明 |
| --- | --- |
| `NMEM001` | 必须以唯一一级标题开头 |
| `NMEM004` | 声明的语义 profile 必须包含有效 ASCII 图 |
| `NMEM011` | 禁止原始 HTML |

## 后续动作

1. 补充公式 LaTeX、源码引用与关键指标口径校验。
"#;

    let mem5_content = r#"# nmem-lint v2：新增 LaTeX 公式、源码绑定与演进链闭环校验

## 一句话结论

`nmem-lint` v2 扩展了 `NMEM013`–`NMEM020` 规则，强制数学公式使用 LaTeX、源码引用绑定完整 commit、关键指标具备 9 列口径表，并要求演进记忆在 `关联` 表中声明被替代 ID。

## 背景与范围

| 维度 | 说明 |
| --- | --- |
| 演进目标 | 替代初代基线规则，消除口头声明演进却未建链的隐患 |
| 规则范围 | `NMEM013`（LaTeX）、`NMEM014-016`（源码）、`NMEM017`（指标）、`NMEM020`（演进链） |

## 流程图

```text
[Markdown Draft] -> [pulldown-cmark AST] -> [Section & Table Check]
                                                      |
                                                      v
[JSON Receipt] <- [Successor Chain NMEM020] <- [ASCII Diagram & LaTeX]
```

## 证据

| 证据项 | 结果 | 结论 |
| --- | --- | --- |
| 单元测试 | 89 passed | 全规则覆盖 |
| 真实草稿回放 | 成功拦截未建链的 replaces 草稿 | 闭环有效 |

## 不变量与边界

| 不变量 | 说明 |
| --- | --- |
| 离线确定性 | `nmem-lint` 不访问网络与 Git 仓库 |

## 替代方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 正则校验全文 | 拒绝 | 易误伤代码块与表格，AST 解析更可靠 |

## 影响与风险

| 风险 | 缓解 |
| --- | --- |
| 规则过严增加写作成本 | 错误回执精确到行号与修复指引 |

## 验证与复核

| 状态 | 检查项 | 结果 |
| --- | --- | --- |
| passed | `cargo clippy -- -D warnings` | 零告警 |

## 关联

| 关系 | 目标记忆 | 说明 |
| --- | --- | --- |
| replaces | `mem_lint_v1` | 完整取代初代基线规则说明 |

## 剩余未知与演进条件

| 未知 | 演进条件 |
| --- | --- |
| 图表子类型扩展 | 新增时序图或状态机校验时创建新演进记忆 |

## 后续动作

1. 在 `nmem-view` 中直接复用 `nmem-lint` 的结构语义，为不同小节与 profile 赋予专属视觉标识。
"#;

    insert_memory(
        &conn,
        "mem_edge_arch_v1",
        "default",
        "nmem-edge 本地优先存储与异步远端收敛架构",
        mem1_content,
        "decision",
        &["nmem-edge", "architecture", "sqlite", "wal"],
        0.95,
        now - 5 * day,
        1,
    )?;
    insert_memory(
        &conn,
        "mem_timeout_rca_v1",
        "default",
        "nmem-edge 60秒超时归因：请求路径同步 touch 阻塞关键路径",
        mem2_content,
        "learning",
        &["nmem-edge", "rca", "timeout", "sqlite"],
        0.9,
        now - 3 * day,
        2,
    )?;
    insert_memory(
        &conn,
        "mem_view_design_v1",
        "default",
        "nmem-view 独立展示层设计：绑定 Edge DB 触发器推送与 TTL 分享",
        mem3_content,
        "decision",
        &["nmem-view", "nmem-edge", "ui", "security"],
        0.92,
        now - day,
        3,
    )?;
    insert_memory(
        &conn,
        "mem_lint_v1",
        "default",
        "nmem-lint 结构化记忆校验规则（初代基线）",
        mem4_content,
        "fact",
        &["nmem-lint", "markdown", "schema"],
        0.7,
        now - 10 * day,
        4,
    )?;
    insert_memory(
        &conn,
        "mem_lint_v2",
        "default",
        "nmem-lint v2：新增 LaTeX 公式、源码绑定与演进链闭环校验",
        mem5_content,
        "decision",
        &["nmem-lint", "markdown", "schema", "latex"],
        0.95,
        now - 2 * day,
        5,
    )?;

    insert_rel(
        &conn,
        "rel_1",
        "mem_view_design_v1",
        "mem_edge_arch_v1",
        "EVOLVES",
        6,
    )?;
    insert_rel(
        &conn,
        "rel_2",
        "mem_timeout_rca_v1",
        "mem_edge_arch_v1",
        "confirms",
        7,
    )?;
    insert_rel(
        &conn,
        "rel_3",
        "mem_view_design_v1",
        "mem_lint_v2",
        "depends_on",
        8,
    )?;
    insert_rel(&conn, "rel_4", "mem_lint_v2", "mem_lint_v1", "replaces", 9)?;
    insert_rel(
        &conn,
        "rel_5",
        "mem_timeout_rca_v1",
        "mem_view_design_v1",
        "supports",
        10,
    )?;

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_memory(
    conn: &Connection,
    edge_id: &str,
    space_id: &str,
    title: &str,
    content: &str,
    unit_type: &str,
    labels: &[&str],
    importance: f64,
    ts: i64,
    gen_val: i64,
) -> Result<()> {
    let canonical = json!({
        "id": edge_id,
        "type": "Memory",
        "space_id": space_id,
        "title": title,
        "content": content,
        "unit_type": unit_type,
        "labels": labels,
        "importance": importance,
        "source": "demo-seed",
        "temporal_context": "present",
    });
    let canonical_json = serde_json::to_string(&canonical)?;
    let digest = sha256_hex(canonical_json.as_bytes());
    conn.execute(
        "INSERT INTO canonical_objects(
            edge_id, space_id, object_type, canonical_json, canonical_digest,
            origin, generation, recorded_at_unix_ms, event_start,
            created_at_unix_ms, updated_at_unix_ms
         ) VALUES (?1, ?2, 'Memory', ?3, ?4, 'local', ?5, ?6, NULL, ?6, ?6)",
        params![edge_id, space_id, canonical_json, digest, gen_val, ts],
    )?;
    for label in labels {
        conn.execute(
            "INSERT INTO object_labels(edge_id, label) VALUES (?1, ?2)",
            params![edge_id, label],
        )?;
    }
    Ok(())
}

fn insert_rel(
    conn: &Connection,
    rel_id: &str,
    from: &str,
    to: &str,
    rel_type: &str,
    gen_val: i64,
) -> Result<()> {
    let canonical_json = serde_json::to_string(&json!({
        "from": from,
        "to": to,
        "type": rel_type,
    }))?;
    let digest = sha256_hex(canonical_json.as_bytes());
    conn.execute(
        "INSERT INTO relationships(
            relationship_id, remote_identity, remote_id, from_edge_id,
            to_edge_id, relation_type, canonical_json, canonical_digest, generation
         ) VALUES (?1, 'local', NULL, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![rel_id, from, to, rel_type, canonical_json, digest, gen_val],
    )?;
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}
