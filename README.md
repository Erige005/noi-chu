# Nổi Chữ

Extension Chrome cho người đọc manga/comic **tiếng Anh** trên web: di chuột vào khung thoại thì chữ trong ảnh nổi lên thành chữ thật, bôi đen, copy hay tra từ (Yomitan…) được.

Chữ được nhận bằng Apple Vision qua một helper nhỏ chạy ngầm trên máy, nên nhanh (khoảng 0,1 giây/trang), không cần mạng, không tốn tiền. **Chỉ chạy trên macOS.**

Ý tưởng hover lấy từ [Bilingual-Manga](https://github.com/B-M-dev/Bilingual-Manga-archive) và [mokuro](https://github.com/kha-white/mokuro).

## Cài đặt

Cần Xcode Command Line Tools (`xcode-select --install`) để biên dịch helper.

```sh
git clone https://github.com/Erige005/noi-chu
cd noi-chu
./install.sh
```

`install.sh` biên dịch helper, chép vào `~/Library/Application Support/NoiChu/` và đăng ký với launchd để nó tự chạy mỗi lần đăng nhập. Gỡ bằng `./uninstall.sh`.

Sau đó nạp extension:

1. Mở `chrome://extensions`, bật **Developer mode**.
2. Bấm **Load unpacked**, chọn thư mục `extension/`.

## Dùng

- Vào trang đọc truyện, bấm icon **N** → **bật trên trang này**, rồi đồng ý khi Chrome hỏi quyền. Lần sau vào lại tên miền đó sẽ tự bật (icon có chữ `on`).
- Nếu popup ghi "Chrome chưa cho chạy trên trang này" (thường do Site access của extension đang là *On click*), bấm **cho phép**.
- Danh sách tên miền sửa tay được ở **danh sách trang** (trong popup, hoặc trang tuỳ chọn của extension). Tên miền con cũng được tính: thêm `mangadex.org` là chạy cả trên `www.mangadex.org`.
- Ảnh đủ lớn (cạnh ngắn ≥ 300px) sẽ tự được đọc khi cuộn tới gần. Di chuột vào khung thoại để hiện chữ. Đang bôi đen thì khung giữ nguyên dù chuột đã rời đi.

## Cách hoạt động

```
trang web ──ảnh──▶ extension ──POST /ocr──▶ helper (127.0.0.1:47853, Apple Vision)
          ◀──lớp chữ trong suốt đè lên khung thoại──
```

- Extension tải lại ảnh theo đúng chính sách Referer mà trang dùng cho ảnh đó (có CDN đòi Referer, có CDN lại chặn khi có Referer), sai thì thử cách còn lại. Nếu vẫn không tải được, nó chụp phần ảnh đang hiện trên màn hình để đọc.
- Web webtoon hay cắt một chương thành nhiều ảnh nối nhau, đường cắt có khi chạy ngang khung thoại. Ảnh nào nằm sát ảnh khác thì được đọc kèm 40% ảnh trên và dưới, nên chữ ở mép ảnh không bị mất.
- Helper gom các dòng chữ gần nhau thành một khung thoại và trả về toạ độ. Chữ ngắt dòng bằng gạch nối được nối lại.
- Helper chỉ nghe trên `127.0.0.1` và chỉ nhận request có header `X-Noi-Chu`, nên trang web thường không gọi được nó.

## Giới hạn

- Chỉ macOS (Apple Vision).
- Trang vẽ truyện bằng `<canvas>` thay vì `<img>` chưa được hỗ trợ.
- Chữ vẽ tay quá cách điệu hoặc chữ hiệu ứng có thể đọc sai.

## Giấy phép

MIT
