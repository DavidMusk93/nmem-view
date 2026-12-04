//! Maintenance probe: run SQL/EXPLAIN against an nmem-edge store with a
//! modern bundled SQLite (the distro `sqlite3` cannot parse STRICT schemas).
//!
//!   cargo run --release --example sqlprobe -- /path/to/store.sqlite3 "SELECT ..."
use rusqlite::Connection;
use std::time::Instant;

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("usage: sqlprobe <store.sqlite3> <sql>");
    let sql = args.next().expect("usage: sqlprobe <store.sqlite3> <sql>");
    // NMEM_VIEW_PROBE_WRITE=1 opens read-write so DDL can be benchmarked on a copy.
    let writable = std::env::var("NMEM_VIEW_PROBE_WRITE").ok().as_deref() == Some("1");
    let flags = if writable {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
    } else {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
    };
    let conn = Connection::open_with_flags(&path, flags)?;
    if !writable {
        conn.pragma_update(None, "query_only", true)?;
    }
    // Row and cell limits keep terminal output readable; an operator
    // enumerating a schema needs both raised.
    let max_rows: usize = std::env::var("NMEM_VIEW_PROBE_ROWS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5);
    let cell_chars: usize = std::env::var("NMEM_VIEW_PROBE_CELL")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(60);
    let started = Instant::now();
    let mut stmt = conn.prepare(&sql)?;
    let cols = stmt.column_count();
    let mut rows = stmt.query([])?;
    let mut n = 0usize;
    while let Some(row) = rows.next()? {
        n += 1;
        if n <= max_rows {
            let mut out = Vec::new();
            for i in 0..cols {
                let v: rusqlite::types::Value = row.get(i)?;
                let text = match v {
                    rusqlite::types::Value::Text(s) => s,
                    other => format!("{other:?}"),
                };
                out.push(text.chars().take(cell_chars).collect::<String>());
            }
            println!("row {n}: {}", out.join(" | "));
        }
    }
    println!("rows={n} elapsed={:?}", started.elapsed());
    Ok(())
}
