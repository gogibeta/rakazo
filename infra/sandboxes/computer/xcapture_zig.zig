//! Bounds-safe Zig core for X11 desktop capture & control primitives.
//!
//! Provides zero-allocation BGRA->RGB pixel conversion, XDamage dirty-rect
//! bounding-box union, and constant-time Bearer token authentication for
//! the sandbox computer control daemon (`control.py` / `xcapture.c`).

const std = @import("std");

pub const Rect = struct {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
};

/// Convert an X11 32-bit BGRA (or BGRX) framebuffer into tightly packed 24-bit RGB
/// in a single linear pass with compile-time bounds safety.
pub fn bgraToRgb(src_bgra: []const u8, dst_rgb: []u8, pixel_count: usize) !void {
    if (src_bgra.len < pixel_count * 4 or dst_rgb.len < pixel_count * 3) {
        return error.BufferTooSmall;
    }
    var i: usize = 0;
    while (i < pixel_count) : (i += 1) {
        const s = i * 4;
        const d = i * 3;
        dst_rgb[d + 0] = src_bgra[s + 2]; // R
        dst_rgb[d + 1] = src_bgra[s + 1]; // G
        dst_rgb[d + 2] = src_bgra[s + 0]; // B
    }
}

/// Merge multiple XDamage rectangles into a single clamped bounding box.
pub fn unionDamageRects(rects: []const Rect, max_w: i32, max_h: i32) ?Rect {
    if (rects.len == 0 or max_w <= 0 or max_h <= 0) return null;

    var min_x: i32 = max_w;
    var min_y: i32 = max_h;
    var max_x: i32 = 0;
    var max_y: i32 = 0;
    var any = false;

    for (rects) |r| {
        if (r.width <= 0 or r.height <= 0) continue;
        const x1 = @max(0, @min(max_w, r.x));
        const y1 = @max(0, @min(max_h, r.y));
        const x2 = @max(0, @min(max_w, r.x + r.width));
        const y2 = @max(0, @min(max_h, r.y + r.height));
        if (x2 <= x1 or y2 <= y1) continue;
        min_x = @min(min_x, x1);
        min_y = @min(min_y, y1);
        max_x = @max(max_x, x2);
        max_y = @max(max_y, y2);
        any = true;
    }

    if (!any) return null;
    return .{
        .x = min_x,
        .y = min_y,
        .width = max_x - min_x,
        .height = max_y - min_y,
    };
}

/// Constant-time Bearer token check matching `control.py`'s `hmac.compare_digest`.
pub fn authorizeBearer(auth_header: []const u8, expected_token: []const u8) bool {
    if (expected_token.len == 0) return false;
    const prefix = "Bearer ";
    if (!std.mem.startsWith(u8, auth_header, prefix)) return false;
    const supplied = auth_header[prefix.len..];
    if (supplied.len != expected_token.len) return false;
    var diff: u8 = 0;
    for (supplied, expected_token) |a, b| {
        diff |= a ^ b;
    }
    return diff == 0;
}

/// Validate X11 display identifier (`:<digits>`).
pub fn isValidDisplay(display: []const u8) bool {
    if (display.len < 2 or display[0] != ':') return false;
    for (display[1..]) |c| {
        if (c < '0' or c > '9') return false;
    }
    return true;
}

test "bgraToRgb converts pixels cleanly and rejects undersized buffers" {
    const bgra = [_]u8{ 10, 20, 30, 255, 40, 50, 60, 255 };
    var rgb: [6]u8 = undefined;
    try bgraToRgb(&bgra, &rgb, 2);
    try std.testing.expectEqualSlices(u8, &[_]u8{ 30, 20, 10, 60, 50, 40 }, &rgb);

    var tiny: [3]u8 = undefined;
    try std.testing.expectError(error.BufferTooSmall, bgraToRgb(&bgra, &tiny, 2));
}

test "unionDamageRects computes clamped bounding box" {
    const rects = [_]Rect{
        .{ .x = -10, .y = 20, .width = 50, .height = 30 },
        .{ .x = 100, .y = 10, .width = 1500, .height = 40 },
    };
    const merged = unionDamageRects(&rects, 1280, 800).?;
    try std.testing.expectEqual(Rect{ .x = 0, .y = 10, .width = 1280, .height = 40 }, merged);
    try std.testing.expect(unionDamageRects(&[_]Rect{}, 1280, 800) == null);
}

test "authorizeBearer performs constant-time check and rejects empty tokens" {
    try std.testing.expect(authorizeBearer("Bearer secret-123", "secret-123"));
    try std.testing.expect(!authorizeBearer("Bearer secret-124", "secret-123"));
    try std.testing.expect(!authorizeBearer("Basic secret-123", "secret-123"));
    try std.testing.expect(!authorizeBearer("Bearer ", ""));
}

test "isValidDisplay enforces :<digits>" {
    try std.testing.expect(isValidDisplay(":1"));
    try std.testing.expect(isValidDisplay(":99"));
    try std.testing.expect(!isValidDisplay(":"));
    try std.testing.expect(!isValidDisplay("1"));
    try std.testing.expect(!isValidDisplay(":1;rm -rf /"));
}
