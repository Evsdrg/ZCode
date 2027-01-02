// 纯内存 PNG 解码、按 margins 裁剪与编码（替代每次 spawn gst-launch 子进程 + /tmp 临时文件）。
//
// crop 参数与旧实现语义一致：(left, top, right, bottom) 为四边裁掉的边距像素数（非右下坐标），
// 输出尺寸严格为 (W - left - right, H - top - bottom)，保证截图坐标投影 1:1 不偏移。

use std::io::Cursor;

use png::{BitDepth, ColorType, Transformations};

pub(crate) fn crop_png(png_data: &[u8], crop: (i32, i32, i32, i32)) -> Result<Vec<u8>, String> {
    let (l, t, r, b) = crop;
    if l <= 0 && t <= 0 && r <= 0 && b <= 0 {
        return Ok(png_data.to_vec());
    }

    let mut dec = png::Decoder::new(Cursor::new(png_data));
    dec.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = dec
        .read_info()
        .map_err(|e| format!("png header decode: {e}"))?;
    let buf_size = reader.output_buffer_size().ok_or("png output buffer size overflow")?;
    let mut buf = vec![0u8; buf_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("png frame decode: {e}"))?;
    let data = &buf[..info.buffer_size()];
    let w = info.width as usize;
    let h = info.height as usize;

    // 统一转成 8-bit RGBA 便于逐行拷贝
    let mut rgba = Vec::with_capacity(w * h * 4);
    match info.color_type {
        ColorType::Rgba => rgba.extend_from_slice(data),
        ColorType::Rgb => {
            for px in data.chunks_exact(3) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        ColorType::Grayscale => {
            for &v in data {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        ColorType::GrayscaleAlpha => {
            for px in data.chunks_exact(2) {
                rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
        }
        ColorType::Indexed => {
            return Err("unexpected indexed PNG after EXPAND transform".to_string());
        }
    }

    let x0 = l.clamp(0, w as i32) as usize;
    let y0 = t.clamp(0, h as i32) as usize;
    let x1 = (w as i32 - r).clamp(0, w as i32) as usize;
    let y1 = (h as i32 - b).clamp(0, h as i32) as usize;
    if x1 <= x0 || y1 <= y0 {
        return Err("crop leaves no pixels".to_string());
    }
    let out_w = x1 - x0;
    let out_h = y1 - y0;

    let mut cropped = Vec::with_capacity(out_w * out_h * 4);
    for y in y0..y1 {
        let start = (y * w + x0) * 4;
        let end = start + out_w * 4;
        cropped.extend_from_slice(&rgba[start..end]);
    }

    let mut out = Vec::with_capacity(out_w * out_h * 2 + 64);
    {
        let mut enc = png::Encoder::new(&mut out, out_w as u32, out_h as u32);
        enc.set_color(ColorType::Rgba);
        enc.set_depth(BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut writer = enc
            .write_header()
            .map_err(|e| format!("png write header: {e}"))?;
        writer
            .write_image_data(&cropped)
            .map_err(|e| format!("png write data: {e}"))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_test_rgba(w: u32, h: u32) -> (Vec<u8>, Vec<u8>) {
        let mut raw = Vec::new();
        for y in 0..h {
            for x in 0..w {
                raw.extend_from_slice(&[(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8, 255]);
            }
        }
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, w, h);
            enc.set_color(ColorType::Rgba);
            enc.set_depth(BitDepth::Eight);
            let mut writer = enc.write_header().unwrap();
            writer.write_image_data(&raw).unwrap();
        }
        (out, raw)
    }

    #[test]
    fn crop_png_margins_and_pixels_exact() {
        let (src, raw) = encode_test_rgba(64, 48);
        // left=10, top=8, right=6, bottom=4 → 宽高 48×36
        let cropped = crop_png(&src, (10, 8, 6, 4)).unwrap();
        let mut dec = png::Decoder::new(Cursor::new(&cropped[..]));
        let mut reader = dec.read_info().unwrap();
        let buf_size = reader.output_buffer_size().unwrap();
        let mut buf = vec![0u8; buf_size];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!((info.width, info.height), (48, 36));
        assert_eq!(info.color_type, ColorType::Rgba);
        let out = &buf[..info.buffer_size()];
        for (oy, ox) in [(0, 0), (35, 47), (17, 23)] {
            let (sx, sy) = (ox + 10, oy + 8);
            let dst_idx = (oy * 48 + ox) * 4;
            let src_idx = (sy * 64 + sx) * 4;
            assert_eq!(&out[dst_idx..dst_idx + 4], &raw[src_idx..src_idx + 4]);
        }
    }

    #[test]
    fn crop_png_zero_margins_passthrough_and_invalid_errors() {
        let (src, _) = encode_test_rgba(16, 16);
        assert_eq!(crop_png(&src, (0, 0, 0, 0)).unwrap(), src);
        assert!(crop_png(b"not a png", (1, 1, 1, 1)).is_err());
        assert!(crop_png(&src, (100, 0, 0, 0)).is_err());
    }
}
