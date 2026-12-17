use std::path::PathBuf;
use std::process::Command;

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "macos" {
        #[cfg(target_os = "macos")]
        {
            compile_macos_system_audio_helper();
            compile_macos_native_bridge();
        }
    }

    tauri_build::build();
}

#[cfg(target_os = "macos")]
fn compile_macos_native_bridge() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let objc_src = manifest_dir.join("native/macos_native.m");
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let obj_out = out_dir.join("macos_native.o");
    let lib_out = out_dir.join("libfennec_macos.a");

    println!("cargo:rerun-if-changed={}", objc_src.display());

    let s1 = Command::new("clang")
        .args([
            "-c",
            "-O2",
            "-fobjc-arc",
            "-mmacosx-version-min=14.2",
            objc_src.to_str().unwrap(),
            "-o",
            obj_out.to_str().unwrap(),
        ])
        .status()
        .expect("Failed running clang for macos_native.m");
    if !s1.success() {
        panic!("clang failed compiling native/macos_native.m");
    }

    let s2 = Command::new("ar")
        .args(["rcs", lib_out.to_str().unwrap(), obj_out.to_str().unwrap()])
        .status()
        .expect("Failed running ar for libfennec_macos.a");
    if !s2.success() {
        panic!("ar failed archiving libfennec_macos.a");
    }

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=fennec_macos");
    println!("cargo:rustc-link-lib=framework=Cocoa");
    println!("cargo:rustc-link-lib=framework=WebKit");
    println!("cargo:rustc-link-lib=framework=CoreAudio");
    println!("cargo:rustc-link-lib=framework=ApplicationServices");
}

#[cfg(target_os = "macos")]
fn compile_macos_system_audio_helper() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let swift_src = manifest_dir.join("swift/SystemAudioTap.swift");
    let info_plist = manifest_dir.join("Info.plist");
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let bin_out = out_dir.join("voicelog-sysaudio-tap");

    println!("cargo:rerun-if-changed={}", swift_src.display());
    println!("cargo:rerun-if-changed={}", info_plist.display());

    let status = Command::new("swiftc")
        .args([
            "-O",
            "-framework",
            "CoreAudio",
            "-framework",
            "AudioToolbox",
            "-framework",
            "Foundation",
            "-Xlinker",
            "-sectcreate",
            "-Xlinker",
            "__TEXT",
            "-Xlinker",
            "__info_plist",
            "-Xlinker",
            info_plist.to_str().unwrap(),
            swift_src.to_str().unwrap(),
            "-o",
            bin_out.to_str().unwrap(),
        ])
        .status()
        .expect("Failed to execute swiftc to compile SystemAudioTap.swift");

    if !status.success() {
        panic!("swiftc failed to compile SystemAudioTap.swift");
    }

    // Also stage a copy into src-tauri/bin/ so Tauri's standalone .app bundle embeds it cleanly
    let staged_dir = manifest_dir.join("bin");
    let _ = std::fs::create_dir_all(&staged_dir);
    let _ = std::fs::copy(&bin_out, staged_dir.join("voicelog-sysaudio-tap"));

    println!(
        "cargo:rustc-env=VOICELOG_SYSAUDIO_HELPER={}",
        bin_out.display()
    );
}
