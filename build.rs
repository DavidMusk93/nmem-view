// rust-embed reads web/dist at compile time; without this hint Cargo will not
// rebuild the crate when only the frontend bundle changed.
fn main() {
    println!("cargo:rerun-if-changed=web/dist");
    println!("cargo:rerun-if-changed=web/index.html");
}
