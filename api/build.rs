fn main() {
    println!("cargo:rerun-if-changed=../installer/nocta.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../installer/nocta.ico");
        res.set("FileDescription", "Nocta playback service");
        res.set("ProductName", "Nocta");
        res.compile().expect("embed icon");
    }
}
