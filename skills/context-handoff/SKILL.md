---
name: context-handoff
description: Theo dõi Context Window của phiên chat hiện tại, mở bảng Context Monitor ở thanh bên, hoặc tạo/đọc file Handoff tóm tắt tiến trình và mở phiên chat mới giữ nguyên đúng model đang dùng. Dùng khi người dùng muốn xem dung lượng context, lưu handoff, chuyển sang phiên chat mới không mất ngữ cảnh, hoặc tiếp nối từ một file Handoff.
---

# Context Monitor & Handoff

Plugin này cung cấp bảng giao diện thanh bên **Context Monitor** và quy trình **Handoff** chuẩn để chuyển tiếp công việc giữa các phiên chat mà không mất ngữ cảnh và giữ nguyên model đang dùng.

## 1. Mở bảng giao diện Context Monitor

Khi người dùng muốn xem dung lượng Context Window hoặc mở Context Monitor, gửi một liên kết pill duy nhất để mở trực tiếp trong thanh bên:

```markdown
[Context Monitor](sidecar://context-monitor/context-monitor/)
```

(Chỉ gửi pill khi plugin `context-monitor` đang được bật.)

## 2. Tiếp nối từ một file Handoff trong phiên chat mới

Khi người dùng (hoặc prompt khởi tạo từ Context Monitor) dẫn tới một file Handoff (ví dụ `HANDOFF_*.md` hoặc `HANDOFF_LATEST.md`):

1. Đọc toàn bộ file Handoff bằng `read_file` ngay bước đầu tiên.
2. Nếu file Handoff có liệt kê artifacts quan trọng hoặc file đang chỉnh sửa dở, đọc các file cần thiết trước khi chỉnh sửa.
3. Tóm tắt ngắn gọn lại cho người dùng biết em đã nắm rõ:
   - Mục tiêu & bối cảnh phiên trước
   - Phần đã hoàn thành
   - Phần đang dang dở / bước tiếp theo
4. Thực hiện tiếp ngay bước đang dở (hoặc hỏi xác nhận nếu có quyết định cần người dùng chốt).

## 3. Tạo Handoff chi tiết theo yêu cầu bằng chat (AI-synthesized)

Nếu người dùng yêu cầu chính Agent hiện tại tự viết một bản Handoff sâu hơn (hoặc bấm nút **Nhờ Agent viết Handoff chi tiết**):

1. Lưu file tóm tắt vào `<appDataDir>/brain/<conversation-id>/HANDOFF_AI.md` gồm 6 mục súc tích:
   - **Mục tiêu & Yêu cầu cốt lõi**
   - **Những gì đã hoàn thành** (kèm đường dẫn tệp tuyệt đối)
   - **Quyết định kỹ thuật / Ràng buộc quan trọng**
   - **Trạng thái hiện tại & Vấn đề còn tồn đọng**
   - **Các bước tiếp theo theo thứ tự ưu tiên**
   - **Tài liệu / Artifact cần đọc lại**
2. Báo đường dẫn file vừa lưu và nhắc người dùng có thể bấm **1-Click: Lưu Handoff & Mở chat mới** trong bảng **Context Monitor** (bảng sẽ tự động nhúng nội dung `HANDOFF_AI.md` nếu tồn tại!).
