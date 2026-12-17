//! Native Zig CLI bridge from inside a Rakazo sandbox to the host MoliPanda
//! Streamable-HTTP MCP server. Drop-in replacement for `molipanda-cli.py` with
//! <2 ms cold start and zero Python runtime overhead.

const std = @import("std");

const DEFAULT_BASE_URL = "http://172.19.0.1:8765";

fn normalizeBaseUrl(raw: []const u8) []const u8 {
    var trimmed = std.mem.trim(u8, raw, " \t\r\n");
    if (trimmed.len == 0) return DEFAULT_BASE_URL;
    while (trimmed.len > 0 and trimmed[trimmed.len - 1] == '/') {
        trimmed = trimmed[0 .. trimmed.len - 1];
    }
    if (std.mem.endsWith(u8, trimmed, "/mcp")) {
        trimmed = trimmed[0 .. trimmed.len - 4];
    }
    return if (trimmed.len == 0) DEFAULT_BASE_URL else trimmed;
}

const HttpResult = struct {
    status: u16,
    body: []u8,
    session_id: ?[]u8,
};

fn httpJson(
    allocator: std.mem.Allocator,
    client: *std.http.Client,
    method: std.http.Method,
    url: []const u8,
    payload: ?[]const u8,
    session_id: ?[]const u8,
    token: []const u8,
) !HttpResult {
    const uri = try std.Uri.parse(url);
    var header_buf: [16 * 1024]u8 = undefined;

    var extra_headers = std.ArrayList(std.http.Header).init(allocator);
    defer extra_headers.deinit();

    try extra_headers.append(.{ .name = "Accept", .value = "application/json" });
    if (payload != null) {
        try extra_headers.append(.{ .name = "Content-Type", .value = "application/json" });
    }
    if (session_id) |sid| {
        try extra_headers.append(.{ .name = "Mcp-Session-Id", .value = sid });
    }
    var auth_buf: ?[]u8 = null;
    defer if (auth_buf) |b| allocator.free(b);
    if (token.len > 0) {
        auth_buf = try std.fmt.allocPrint(allocator, "Bearer {s}", .{token});
        try extra_headers.append(.{ .name = "Authorization", .value = auth_buf.? });
    }

    var req = try client.open(method, uri, .{
        .server_header_buffer = &header_buf,
        .extra_headers = extra_headers.items,
    });
    defer req.deinit();

    if (payload) |p| {
        req.transfer_encoding = .{ .content_length = p.len };
        try req.send();
        try req.writeAll(p);
    } else {
        try req.send();
    }
    try req.finish();
    try req.wait();

    var resp_sid: ?[]u8 = null;
    var it = req.response.iterateHeaders();
    while (it.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "Mcp-Session-Id")) {
            resp_sid = try allocator.dupe(u8, h.value);
            break;
        }
    }

    const body = try req.reader().readAllAlloc(allocator, 8 * 1024 * 1024);
    return .{
        .status = @intFromEnum(req.response.status),
        .body = body,
        .session_id = resp_sid,
    };
}

fn extractResultText(allocator: std.mem.Allocator, body: []const u8) ?[]u8 {
    const parsed = std.json.parseFromSlice(std.json.Value, allocator, body, .{}) catch return null;
    defer parsed.deinit();

    const root = switch (parsed.value) {
        .object => |o| o,
        else => return null,
    };
    const result_val = root.get("result") orelse return null;
    const result_obj = switch (result_val) {
        .object => |o| o,
        else => return null,
    };
    const content_val = result_obj.get("content") orelse return null;
    const content_arr = switch (content_val) {
        .array => |a| a,
        else => return null,
    };

    var out = std.ArrayList(u8).init(allocator);
    errdefer out.deinit();
    var count: usize = 0;
    for (content_arr.items) |item| {
        const obj = switch (item) {
            .object => |o| o,
            else => continue,
        };
        const text_val = obj.get("text") orelse continue;
        const text = switch (text_val) {
            .string => |s| s,
            else => continue,
        };
        if (count > 0) out.append('\n') catch return null;
        out.appendSlice(text) catch return null;
        count += 1;
    }
    if (count == 0 or out.items.len == 0) {
        out.deinit();
        return null;
    }
    return out.toOwnedSlice() catch null;
}

fn responseIsError(allocator: std.mem.Allocator, body: []const u8) bool {
    const parsed = std.json.parseFromSlice(std.json.Value, allocator, body, .{}) catch return false;
    defer parsed.deinit();
    const root = switch (parsed.value) {
        .object => |o| o,
        else => return false,
    };
    const result_val = root.get("result") orelse return false;
    const result_obj = switch (result_val) {
        .object => |o| o,
        else => return false,
    };
    const err_val = result_obj.get("isError") orelse return false;
    return switch (err_val) {
        .bool => |b| b,
        else => false,
    };
}

fn jsonEscapeAlloc(allocator: std.mem.Allocator, input: []const u8) ![]u8 {
    var out = std.ArrayList(u8).init(allocator);
    errdefer out.deinit();
    try std.json.encodeJsonString(input, .{}, out.writer());
    return out.toOwnedSlice();
}

pub fn main() !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    defer _ = gpa.deinit();
    const allocator = gpa.allocator();

    const args = try std.process.argsAlloc(allocator);
    defer std.process.argsFree(allocator, args);

    const raw_base = std.process.getEnvVarOwned(allocator, "MOLIPANDA_URL") catch try allocator.dupe(u8, "");
    defer allocator.free(raw_base);
    const base_url = normalizeBaseUrl(raw_base);

    const raw_token = std.process.getEnvVarOwned(allocator, "MOLIPANDA_MCP_TOKEN") catch try allocator.dupe(u8, "");
    defer allocator.free(raw_token);
    const token = std.mem.trim(u8, raw_token, " \t\r\n");

    const stdout = std.io.getStdOut().writer();
    const stderr = std.io.getStdErr().writer();

    if (args.len < 2 or std.mem.eql(u8, args[1], "-h") or std.mem.eql(u8, args[1], "--help")) {
        try stderr.print(
            "Usage: molipanda-browser <health|open|navigate|tree|markdown|screenshot> [args...]\nEndpoint: {s}\n",
            .{base_url},
        );
        return;
    }

    var cmd: []const u8 = args[1];
    var url_arg: ?[]const u8 = if (args.len >= 3) args[2] else null;
    const extra_arg: ?[]const u8 = if (args.len >= 4) args[3] else null;

    if (std.mem.startsWith(u8, cmd, "http://") or std.mem.startsWith(u8, cmd, "https://")) {
        url_arg = cmd;
        cmd = "open";
    }

    var client = std.http.Client{ .allocator = allocator };
    defer client.deinit();

    if (std.mem.eql(u8, cmd, "health")) {
        const endpoint = try std.fmt.allocPrint(allocator, "{s}/health", .{base_url});
        defer allocator.free(endpoint);
        const res = httpJson(allocator, &client, .GET, endpoint, null, null, token) catch |err| {
            try stdout.print("{{\"error\":\"{s}\"}}\n", .{@errorName(err)});
            std.process.exit(1);
        };
        defer allocator.free(res.body);
        defer if (res.session_id) |s| allocator.free(s);
        try stdout.print("{s}\n", .{if (res.body.len > 0) res.body else "{}"});
        if (res.status < 200 or res.status >= 300) std.process.exit(1);
        return;
    }

    const is_browser_cmd = std.mem.eql(u8, cmd, "open") or
        std.mem.eql(u8, cmd, "navigate") or
        std.mem.eql(u8, cmd, "tree") or
        std.mem.eql(u8, cmd, "markdown") or
        std.mem.eql(u8, cmd, "screenshot");

    if (!is_browser_cmd) {
        try stderr.print("error: unknown command '{s}'\n", .{cmd});
        std.process.exit(2);
    }

    const raw_url = url_arg orelse {
        try stderr.writeAll("error: URL required\n");
        std.process.exit(2);
    };

    const full_url = if (std.mem.indexOf(u8, raw_url, "://") != null)
        try allocator.dupe(u8, raw_url)
    else
        try std.fmt.allocPrint(allocator, "https://{s}", .{raw_url});
    defer allocator.free(full_url);

    const mcp_url = try std.fmt.allocPrint(allocator, "{s}/mcp", .{base_url});
    defer allocator.free(mcp_url);

    // 1. Initialize MCP session
    const init_payload =
        \\{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"rakazo-sandbox-cli","version":"1.0.0"}}}
    ;
    const init_res = httpJson(allocator, &client, .POST, mcp_url, init_payload, null, token) catch |err| {
        try stdout.print("{{\"error\":\"{s}\"}}\n", .{@errorName(err)});
        std.process.exit(1);
    };
    defer allocator.free(init_res.body);
    const sid = init_res.session_id orelse {
        try stdout.print("{s}\n", .{if (init_res.body.len > 0) init_res.body else "{\"error\":\"failed to initialize MoliPanda session\"}"});
        std.process.exit(1);
    };
    defer allocator.free(sid);
    if (init_res.status < 200 or init_res.status >= 300) {
        try stdout.print("{s}\n", .{init_res.body});
        std.process.exit(1);
    }

    // Best-effort session cleanup on exit
    defer {
        if (httpJson(allocator, &client, .DELETE, mcp_url, null, sid, token)) |del_res| {
            allocator.free(del_res.body);
            if (del_res.session_id) |s| allocator.free(s);
        } else |_| {}
    }

    // 2. Navigate via goto
    const escaped_url = try jsonEscapeAlloc(allocator, full_url);
    defer allocator.free(escaped_url);
    const goto_payload = try std.fmt.allocPrint(
        allocator,
        "{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{{\"name\":\"goto\",\"arguments\":{{\"url\":{s}}}}}}}",
        .{escaped_url},
    );
    defer allocator.free(goto_payload);

    const nav_res = httpJson(allocator, &client, .POST, mcp_url, goto_payload, sid, token) catch |err| {
        try stdout.print("{{\"error\":\"{s}\"}}\n", .{@errorName(err)});
        std.process.exit(1);
    };
    defer allocator.free(nav_res.body);
    defer if (nav_res.session_id) |s| allocator.free(s);
    if (nav_res.status < 200 or nav_res.status >= 300 or responseIsError(allocator, nav_res.body)) {
        try stdout.print("{s}\n", .{nav_res.body});
        std.process.exit(1);
    }

    // 3. Dispatch command tool
    const tool_payload = if (std.mem.eql(u8, cmd, "open") or std.mem.eql(u8, cmd, "navigate"))
        try allocator.dupe(u8, "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"fast_page_data\",\"arguments\":{\"max_chars\":4000}}}")
    else if (std.mem.eql(u8, cmd, "tree"))
        try allocator.dupe(u8, "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"tree\",\"arguments\":{}}}")
    else if (std.mem.eql(u8, cmd, "markdown"))
        try allocator.dupe(u8, "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"markdown\",\"arguments\":{}}}")
    else if (extra_arg) |path_arg| blk: {
        const escaped_path = try jsonEscapeAlloc(allocator, path_arg);
        defer allocator.free(escaped_path);
        break :blk try std.fmt.allocPrint(
            allocator,
            "{{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{{\"name\":\"screenshot\",\"arguments\":{{\"path\":{s}}}}}}}",
            .{escaped_path},
        );
    } else try allocator.dupe(u8, "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"screenshot\",\"arguments\":{}}}");
    defer allocator.free(tool_payload);

    const tool_res = httpJson(allocator, &client, .POST, mcp_url, tool_payload, sid, token) catch |err| {
        try stdout.print("{{\"error\":\"{s}\"}}\n", .{@errorName(err)});
        std.process.exit(1);
    };
    defer allocator.free(tool_res.body);
    defer if (tool_res.session_id) |s| allocator.free(s);

    if (extractResultText(allocator, tool_res.body)) |text| {
        defer allocator.free(text);
        try stdout.print("{s}\n", .{text});
    } else {
        try stdout.print("{s}\n", .{tool_res.body});
    }
    if (tool_res.status < 200 or tool_res.status >= 300) std.process.exit(1);
}

test "normalizeBaseUrl strips trailing slash and /mcp suffix" {
    try std.testing.expectEqualStrings(DEFAULT_BASE_URL, normalizeBaseUrl(""));
    try std.testing.expectEqualStrings("http://127.0.0.1:8765", normalizeBaseUrl("http://127.0.0.1:8765/"));
    try std.testing.expectEqualStrings("http://127.0.0.1:8765", normalizeBaseUrl("http://127.0.0.1:8765/mcp"));
    try std.testing.expectEqualStrings("http://127.0.0.1:8765", normalizeBaseUrl("  http://127.0.0.1:8765/mcp/  "));
}

test "extractResultText joins text items from MCP result content" {
    const sample =
        \\{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Line A"},{"type":"text","text":"Line B"}]}}
    ;
    const text = extractResultText(std.testing.allocator, sample).?;
    defer std.testing.allocator.free(text);
    try std.testing.expectEqualStrings("Line A\nLine B", text);
}

test "responseIsError detects isError flag" {
    try std.testing.expect(responseIsError(std.testing.allocator, "{\"result\":{\"isError\":true}}"));
    try std.testing.expect(!responseIsError(std.testing.allocator, "{\"result\":{\"isError\":false}}"));
}
