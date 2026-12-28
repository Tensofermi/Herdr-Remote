//! Test-only TypeScript emitter for contract.rs. Adding an unsupported Rust
//! type fails compilation instead of silently widening a response to "any".
use super::Object;
use std::path::Path;

pub(super) trait Type {
    const OPTIONAL: bool = false;
    fn name() -> String;
}

macro_rules! names {
    ($($kind:ty => $name:expr),+ $(,)?) => {
        $(impl Type for $kind {
            fn name() -> String { $name.to_owned() }
        })+
    };
}
names! {
    String => "string",
    bool => "boolean",
    i64 => "number",
    u64 => "number",
    u32 => "number",
    f64 => "number",
}

impl<T: Type> Type for Option<T> {
    const OPTIONAL: bool = true;
    fn name() -> String {
        format!("{} | null", T::name())
    }
}

impl<T: Type> Type for Vec<T> {
    fn name() -> String {
        format!("Array<{}>", T::name())
    }
}

impl<T: Type> Type for super::StrictObject<T> {
    fn name() -> String {
        T::name()
    }
}

impl<T: Type> Type for Object<T> {
    fn name() -> String {
        T::name()
    }
}

pub(super) fn field<T: Type>(out: &mut String, rust_name: &str, rename: &[&str]) {
    let name = rename.first().copied().unwrap_or(rust_name);
    let optional = if T::OPTIONAL { "?" } else { "" };
    out.push_str(&format!("  {name}{optional}: {};\n", T::name()));
}

const FILE: &str = "../ui/direct/wire.generated.ts";

#[test]
fn current() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FILE);
    let saved = std::fs::read_to_string(path).unwrap_or_default();
    assert_eq!(
        saved.replace("\r\n", "\n"),
        super::typescript(),
        "Regenerate with cargo test --manifest-path core/Cargo.toml contract::wire_types::write -- --ignored"
    );
}

#[test]
#[ignore = "explicitly updates the versioned bindings"]
fn write() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FILE);
    std::fs::write(path, super::typescript()).unwrap();
}
