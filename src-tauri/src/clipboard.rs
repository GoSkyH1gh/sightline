//! Copy a photo to the OS clipboard from the native shell.
//!
//! The WebView's Clipboard API (`navigator.clipboard.write`) rejects image
//! writes in WebView2, so the frontend invokes this command with the file path
//! instead. Decoding and clipboard access happen in Rust, which works on
//! Windows, macOS and Linux and avoids sending the pixels over the JS bridge.

use std::borrow::Cow;
use std::path::Path;

use image::{DynamicImage, ImageDecoder, ImageReader, metadata::Orientation};

/// Decode an image file to raw RGBA, applying EXIF orientation so the copied
/// pixels match how the photo is displayed.
fn load_rgba(path: &Path) -> Result<(Vec<u8>, u32, u32), String> {
    let reader = ImageReader::open(path)
        .map_err(|e| format!("Could not open the image: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("Could not read the image: {e}"))?;
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("Could not decode the image: {e}"))?;
    let orientation = decoder
        .orientation()
        .unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Could not decode the image: {e}"))?;
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    Ok((rgba.into_raw(), width, height))
}

#[tauri::command]
pub fn copy_image_to_clipboard(path: String) -> Result<(), String> {
    if !Path::new(&path).is_file() {
        return Err("The image file no longer exists.".into());
    }
    let (bytes, width, height) = load_rgba(Path::new(&path))?;
    let mut clipboard = arboard::Clipboard::new()
        .map_err(|e| format!("Could not open the system clipboard: {e}"))?;
    clipboard
        .set_image(arboard::ImageData {
            bytes: Cow::Owned(bytes),
            width: width as usize,
            height: height as usize,
        })
        .map_err(|e| format!("Could not copy the image: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_png_to_rgba() {
        let dir = std::env::temp_dir().join(format!(
            "sightline-clipboard-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("pixel.png");
        image::RgbaImage::from_pixel(2, 1, image::Rgba([255, 0, 0, 255]))
            .save(&path)
            .unwrap();
        let (bytes, width, height) = load_rgba(&path).unwrap();
        assert_eq!((width, height), (2, 1));
        assert_eq!(bytes, vec![255, 0, 0, 255, 255, 0, 0, 255]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_file_is_an_error() {
        let missing = std::env::temp_dir().join("sightline-no-such-image.png");
        assert!(load_rgba(&missing).is_err());
    }
}
