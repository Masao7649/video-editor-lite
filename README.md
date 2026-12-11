# Video Editor Lite

Trình chỉnh sửa video nhẹ, mượt, nhanh cho điện thoại — làm lại từ đầu theo phong cách CapCut mobile, thay cho bản Video Editor cũ (video-editor-web) hay gặp lỗi kẹt.

## Khác gì bản cũ

- **Không có service worker** — app luôn tải bản mới nhất từ mạng, không còn lỗi bản cũ lưu trong bộ nhớ.
- **Âm thanh tạo lười (lazy)** — AudioContext chỉ tạo khi bấm Phát/Xuất, không bao giờ tạo lúc mở trang, nên không còn lỗi video đen sau khi chuyển âm thanh.
- **File tải kèm số phiên bản** (`app.js?v=1`, `style.css?v=1`) — mỗi lần cập nhật là trình duyệt tải file mới, không dùng bản cũ.
- **Quy tắc `.hidden` có từ đầu** — bản cũ từng vô tình xóa mất dòng này nên bảng xuất không đóng được.
- **Giao diện kiểu CapCut mobile** — xem trước trên, timeline giữa, thanh công cụ dưới, bấm công cụ mở bảng trượt lên.

## Tính năng

Nhập video · cắt/tách/nhân đôi/xóa đoạn · chữ phủ (vị trí, căn lề, cỡ, màu, hiệu ứng) · nhãn dán emoji · bộ lọc + chỉnh sáng/tương phản/bão hòa · tốc độ video 0.5–2x · nhạc nền (chọn file, lấy từ Voice Clone, thu âm lời thoại, tách âm thanh từ video, chỉnh âm lượng/tốc độ/cắt/lặp) · tỉ lệ 9:16/16:9/1:1 · xoay/lật · hoàn tác/làm lại · xuất MP4/WebM.

## Chạy

Mở bằng GitHub Pages. Cài lên màn hình chính iPhone: mở link trong Safari → Chia sẻ → "Thêm vào Màn hình chính".
