//! Image dimensions for the gallery's layout, and small previews for its
//! wall. A shared image can be tens of megabytes; a wall of forty of them is
//! slow to fetch and heavy to decode on a phone. A preview fits [`BOX`], is
//! made once on first request and kept in the cache beside the archive.
use crate::error::{Error, Result};
use image::{DynamicImage, ImageDecoder, ImageReader, imageops::FilterType};
use std::{
    fs,
    io::{BufReader, Cursor},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

/// A preview fits this box (width, height): wall rows are at most 240 px
/// high, drawn at up to 2× density.
pub const BOX: (u32, u32) = (1440, 480);
/// Larger images are not decoded for a preview; the wall shows the original.
const MAX_PIXELS: u64 = 50_000_000;
const MAX_SIDE: u32 = 30_000;
const MAX_ALLOC: u64 = 512 * 1024 * 1024;
const JPEG_QUALITY: u8 = 82;

fn reader(path: &Path) -> Result<ImageReader<BufReader<fs::File>>> {
    let mut reader = ImageReader::new(BufReader::new(fs::File::open(path)?))
        .with_guessed_format()
        .map_err(Error::Io)?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);
    Ok(reader)
}

fn invalid(error: image::ImageError) -> Error {
    Error::Invalid(format!("image: {error}"))
}

/// Width and height as a browser draws the image (EXIF rotation applied),
/// read from its header. None for formats this build does not read (SVG,
/// AVIF, HEIC) and for damaged files.
pub fn dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut decoder = reader(path).ok()?.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    let turned = matches!(
        decoder.orientation().ok()?,
        image::metadata::Orientation::Rotate90
            | image::metadata::Orientation::Rotate270
            | image::metadata::Orientation::Rotate90FlipH
            | image::metadata::Orientation::Rotate270FlipH
    );
    (width > 0 && height > 0).then_some(if turned {
        (height, width)
    } else {
        (width, height)
    })
}

/// A made preview: its bytes and their media type.
pub struct Preview {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

/// The media type of preview bytes (they are stored without an extension).
pub fn mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else {
        "image/jpeg"
    }
}

/// An original of at most this many pixels that is no larger in bytes than
/// its preview is shown as it is (flat drawings compress better as PNG).
const LIGHT_PIXELS: u64 = 4_000_000;

/// The preview of `source`, or None when the wall should show the original:
/// it already fits [`BOX`], or it is a light file no preview would beat.
/// Decodes the whole image: call it off the async runtime.
pub fn make(source: &Path) -> Result<Option<Preview>> {
    let mut decoder = reader(source)?.into_decoder().map_err(invalid)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Error::Limit(format!(
            "image is {width}×{height}; previews stop at {} megapixels",
            MAX_PIXELS / 1_000_000
        )));
    }
    let orientation = decoder.orientation().map_err(invalid)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(invalid)?;
    image.apply_orientation(orientation);
    let (width, height) = (image.width(), image.height());
    if width <= BOX.0 && height <= BOX.1 {
        return Ok(None);
    }
    let scale = f64::min(
        f64::from(BOX.0) / f64::from(width),
        f64::from(BOX.1) / f64::from(height),
    );
    let w = ((f64::from(width) * scale).round() as u32).max(1);
    let h = ((f64::from(height) * scale).round() as u32).max(1);
    // A large reduction first averages down to twice the target (cheap), then
    // filters to size (sharp text in screenshots).
    let image = if scale < 0.25 {
        image.thumbnail_exact(w * 2, h * 2)
    } else {
        image
    };
    let small = image.resize_exact(w, h, FilterType::CatmullRom);
    let mut bytes = Cursor::new(Vec::with_capacity(96 * 1024));
    let transparent =
        small.color().has_alpha() && small.to_rgba8().pixels().any(|pixel| pixel.0[3] < 250);
    let mime = if transparent {
        small
            .write_to(&mut bytes, image::ImageFormat::Png)
            .map_err(invalid)?;
        "image/png"
    } else {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY)
            .encode_image(&small.to_rgb8())
            .map_err(invalid)?;
        "image/jpeg"
    };
    let bytes = bytes.into_inner();
    let original = fs::metadata(source)?.len();
    if original <= bytes.len() as u64 && u64::from(width) * u64::from(height) <= LIGHT_PIXELS {
        return Ok(None);
    }
    Ok(Some(Preview { bytes, mime }))
}

/// Where the preview of an archived file is kept: by its place in the cache,
/// its size and its modification time, so a replaced file gets a new one.
/// An empty file there records that the original needs no preview.
pub fn cached(root: &Path, relative: &str, meta: &fs::Metadata) -> PathBuf {
    use sha2::{Digest, Sha256};
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let key = format!(
        "{:x}",
        Sha256::digest(format!(
            "{relative}\0{}\0{modified}\0{}x{}q{JPEG_QUALITY}",
            meta.len(),
            BOX.0,
            BOX.1
        ))
    );
    root.join("thumbs").join(&key[..2]).join(&key[2..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    fn save(dir: &Path, name: &str, image: &RgbaImage) -> PathBuf {
        let path = dir.join(name);
        image.save(&path).unwrap();
        path
    }

    #[test]
    fn a_large_image_gets_a_preview_that_fits_the_box_and_keeps_its_shape() {
        let dir = tempfile::tempdir().unwrap();
        let wide = save(
            dir.path(),
            "wide.png",
            &RgbaImage::from_pixel(4200, 1400, Rgba([20, 120, 60, 255])),
        );
        assert_eq!(dimensions(&wide), Some((4200, 1400)));
        let preview = make(&wide).unwrap().unwrap();
        // Opaque, although the file has an alpha channel: a JPEG.
        assert_eq!(preview.mime, "image/jpeg");
        assert_eq!(mime(&preview.bytes), "image/jpeg");
        let small = image::load_from_memory(&preview.bytes).unwrap();
        assert_eq!((small.width(), small.height()), (1440, 480));

        let tall = save(
            dir.path(),
            "tall.png",
            &RgbaImage::from_pixel(900, 7200, Rgba([200, 30, 30, 255])),
        );
        let small = image::load_from_memory(&make(&tall).unwrap().unwrap().bytes).unwrap();
        assert_eq!((small.width(), small.height()), (60, 480));
    }

    #[test]
    fn transparency_is_kept_and_a_small_original_needs_no_preview() {
        let dir = tempfile::tempdir().unwrap();
        let mut glass = RgbaImage::from_pixel(2400, 2400, Rgba([0, 0, 0, 0]));
        for x in 600..1800 {
            for y in 600..1800 {
                glass.put_pixel(x, y, Rgba([255, 255, 255, 255]));
            }
        }
        let preview = make(&save(dir.path(), "glass.png", &glass))
            .unwrap()
            .unwrap();
        assert_eq!(preview.mime, "image/png");
        assert_eq!(mime(&preview.bytes), "image/png");
        let small = image::load_from_memory(&preview.bytes).unwrap().to_rgba8();
        assert_eq!((small.width(), small.height()), (480, 480));
        assert_eq!(small.get_pixel(5, 5).0[3], 0);
        assert_eq!(small.get_pixel(240, 240).0[3], 255);

        let icon = save(
            dir.path(),
            "icon.png",
            &RgbaImage::from_pixel(64, 64, Rgba([1, 2, 3, 255])),
        );
        assert!(make(&icon).unwrap().is_none());
        // A line drawing a little over the box is lighter as the PNG it is.
        let mut grid = RgbaImage::from_pixel(1600, 800, Rgba([250, 250, 250, 255]));
        for (x, y, pixel) in grid.enumerate_pixels_mut() {
            if x % 8 == 0 || y % 8 == 0 {
                *pixel = Rgba([10, 10, 10, 255]);
            }
        }
        assert!(
            make(&save(dir.path(), "grid.png", &grid))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn what_is_not_an_image_has_no_dimensions_and_no_preview() {
        let dir = tempfile::tempdir().unwrap();
        let svg = dir.path().join("drawing.svg");
        fs::write(&svg, "<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();
        assert_eq!(dimensions(&svg), None);
        assert!(make(&svg).is_err());
        assert_eq!(dimensions(&dir.path().join("absent.png")), None);
    }

    #[test]
    fn a_replaced_file_gets_a_new_place() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.png");
        fs::write(&file, b"one").unwrap();
        let first = cached(
            dir.path(),
            "hosts/k/archive/a/a.png",
            &fs::metadata(&file).unwrap(),
        );
        fs::write(&file, b"three").unwrap();
        let second = cached(
            dir.path(),
            "hosts/k/archive/a/a.png",
            &fs::metadata(&file).unwrap(),
        );
        assert_ne!(first, second);
        assert!(first.starts_with(dir.path().join("thumbs")));
        assert_ne!(
            second,
            cached(
                dir.path(),
                "hosts/k/archive/b/a.png",
                &fs::metadata(&file).unwrap()
            )
        );
    }
}
