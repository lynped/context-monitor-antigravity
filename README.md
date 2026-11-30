# Context Monitor for Antigravity

> **Lưu ý nền tảng:** Đây là plugin dành riêng cho **Google Antigravity** (sử dụng kiến trúc `sidecar_sdk`, `ConversationService`, Lifecycle Hooks và Auxiliary Pane), hoàn toàn tách biệt với phiên bản Codex.

Plugin giao diện thanh bên (Auxiliary Pane) cho **Antigravity** giúp theo dõi mức sử dụng **Context Window** theo thời gian thực, phân tích mức tiêu thụ Quota theo phần việc, lưu **Handoff** tóm tắt tiến trình đang làm và mở ngay phiên chat mới **trỏ đúng vào model đang dùng ở phiên cũ**.

---

## Tính năng chính

1. **Theo dõi Context Window theo thời gian thực**
   - Đọc trực tiếp số liệu token chuẩn từ `transcript.jsonl` (`input_tokens + cache_read_tokens`) của phiên chat đang mở.
   - Vòng tròn tiến độ hiển thị `%` và trạng thái chế độ (`Tự động` / `Thủ công`), tự đồng bộ giao diện Light / Dark Mode của Antigravity.
   - Tự động đổi màu theo ngưỡng: Xanh (`<150K`), Vàng (`150K–300K`), Đỏ (`≥300K`) kèm gợi ý hành động; tự động co ngưỡng hiệu dụng về tối đa `60% / 80%` với các model giới hạn nhỏ như Claude (`200K`) hoặc GPT-OSS (`128K`).
   - Tự nhận diện tên Model và dung lượng ngữ cảnh (`1.00M`, `200K`, `128K`...), đồng bộ danh mục động qua `agy models`.

2. **1-Click: Lưu Handoff & Mở chat mới**
   - Tự động trích xuất từ phiên hiện tại: mục tiêu ban đầu, các yêu cầu chính của người dùng, checklist tiến trình (`update_steps`), danh sách tệp đã tạo/sửa, artifacts và phản hồi gần nhất của Agent (từ `transcript_full.jsonl`).
   - Hỗ trợ nút **Nhờ Agent tóm tắt sâu** (tạo `HANDOFF_AI.md` và tự động nhúng vào bản Handoff khi chuyển phiên).
   - Lưu file Markdown tại `sidecar_data/context-monitor/context-monitor/data/handoffs/` và bản gương `brain/<convId>/HANDOFF_LATEST.md`.
   - Tự động gọi `ConversationService/CreateConversation` để mở phiên chat mới trong đúng Project/Environment, **giữ nguyên đúng Model ID phiên cũ** (hoặc dùng model chỉ định), gửi sẵn prompt yêu cầu đọc file Handoff và tiếp tục công việc.

3. **Phân tích Quota & Hiệu quả xử lý**
   - Tự phân loại công việc theo nhóm và theo từng đầu việc cụ thể (`update_focus` / lượt chat), chỉ ra nhóm tốn quota nhất và nhóm model xử lý hiệu quả nhất dựa trên trọng số minh bạch `Input mới + 4×Output + 0.1×Cache`, tỉ lệ Cache hit và tỉ lệ không lỗi.

4. **Chi tiết kỹ thuật, Biểu đồ & Lịch sử Handoff**
   - Biểu đồ SVG trực quan mức tăng Context theo từng bước gọi model.
   - Thông số chi tiết: Input mới, Cache đọc lại (`Cache hit %`), Output tích lũy, số lượt hỏi / tool calls, Model ID gốc, trạng thái phiên (`IDLE` / `RUNNING`).
   - Lịch sử các file Handoff đã tạo kèm nút mở xem nhanh ngay trong thanh bên.

5. **Cài đặt tự động & Hook mở nhanh**
   - Tùy chỉnh ngưỡng Vàng / Đỏ / Ngưỡng Tự động Handoff (`K tokens`), chọn model đích và prompt tùy biến.
   - Chế độ **Tự động Handoff** chỉ kích hoạt khi phiên ở trạng thái rảnh (`IDLE`), kèm đếm ngược 5 giây có nút Hủy để không cắt ngang tác vụ đang chạy.
   - Lifecycle Hook (`SessionStart` + `PreInvocation`) tự chèn thanh mở nhanh `0-token` một lần mỗi phiên trong GUI Antigravity và tự động bỏ qua khi chạy `antigravity-cli`.

---

## Cài đặt

### Yêu cầu
- **Antigravity** (hỗ trợ Sidecar UI & `sidecar_sdk`).
- **Node.js** (đã có trong `PATH` cho hook `session_start.mjs`).

### Cách 1: Cài trực tiếp từ GitHub (Windows PowerShell)

```powershell
git clone https://github.com/lynped/context-monitor-antigravity.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
agy plugin validate "$env:USERPROFILE\.gemini\config\plugins\context-monitor" --strict
agy plugin enable context-monitor
```

### Cách 2: Cài trực tiếp từ GitHub (macOS / Linux)

```bash
git clone https://github.com/lynped/context-monitor-antigravity.git ~/.gemini/config/plugins/context-monitor
agy plugin validate ~/.gemini/config/plugins/context-monitor --strict
agy plugin enable context-monitor
```

Sau khi bật plugin, mở bảng bằng cách:
- Bấm nút `+` trên thanh tab bên phải (Auxiliary Pane) → chọn **Context Monitor** (khuyên dùng: chuột phải tab → **Pin Tab** để giữ mở cố định).
- Hoặc bấm trực tiếp vào pill **[Context Monitor](sidecar://context-monitor/context-monitor/)** hiển thị ở đầu phiên chat.

---

## Cấu trúc thư mục

```text
context-monitor-antigravity/
├── plugin.json                     # Manifest plugin Antigravity
├── hooks.json                      # Hook SessionStart + PreInvocation
├── assets/
│   └── logo.svg                    # Biểu tượng plugin
├── scripts/
│   └── session_start.mjs           # Hook chèn thanh mở nhanh 0-token (tự bỏ qua CLI)
├── sidecars/
│   └── context-monitor/
│       ├── sidecar.json            # Cấu hình Sidecar AUX_PANE
│       ├── main.mjs                # Backend Node.js (SidecarApp, parser, analytics, Handoff)
│       ├── index.html              # Giao diện Auxiliary Pane
│       ├── app.js                  # Logic UI, polling, Auto-Handoff, biểu đồ SVG
│       └── styles.css              # Giao diện tự đồng bộ Light/Dark Mode
└── skills/
    └── context-handoff/
        └── SKILL.md                # Skill hướng dẫn Agent đọc/viết Handoff
```

## Giấy phép

MIT License — Xem chi tiết trong [LICENSE](./LICENSE).
