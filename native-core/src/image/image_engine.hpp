#pragma once

#include <cstdint>
#include <span>
#include <stdexcept>
#include <string>
#include <vector>

namespace luker::native::image {

class ImageError : public std::runtime_error {
public:
    ImageError(std::string code, std::string message)
        : std::runtime_error(std::move(message)), code_(std::move(code)) {}

    const std::string& code() const noexcept { return code_; }

private:
    std::string code_;
};

struct PngCardReadResult {
    std::string data;
    std::string keyword;
};

struct CardTextChunk {
    std::string keyword;
    std::string data;
};

struct ImageProbeResult {
    std::string format;
    int32_t width = 0;
    int32_t height = 0;
    bool is_animated = false;
};

enum class ResizeMode {
    Exact,
    Contain,
    Cover,
};

enum class OutputFormat {
    Png,
    Jpeg,
    Webp,
};

struct CropRect {
    bool enabled = false;
    double x = 0.0;
    double y = 0.0;
    double width = 0.0;
    double height = 0.0;
};

struct ResizeSpec {
    bool enabled = false;
    int32_t width = 0;
    int32_t height = 0;
    ResizeMode mode = ResizeMode::Exact;
};

struct ProcessOptions {
    CropRect crop;
    ResizeSpec resize;
    OutputFormat format = OutputFormat::Png;
    int32_t quality = 95;
    uint64_t max_pixels = 0;
};

struct ProcessResult {
    std::vector<uint8_t> buffer;
    int32_t width = 0;
    int32_t height = 0;
    int32_t source_width = 0;
    int32_t source_height = 0;
    std::string format;
};

// PNG structural validation & character card chunk primitives (zero pixel decode).
bool is_valid_png(std::span<const uint8_t> data) noexcept;
PngCardReadResult read_card_chunks(std::span<const uint8_t> png_bytes);
std::vector<uint8_t> write_card_png(std::span<const uint8_t> png_bytes, const std::vector<CardTextChunk>& chunks);
std::vector<uint8_t> strip_card_metadata(std::span<const uint8_t> png_bytes);

// Fast header-only probing (PNG/JPEG/WebP/GIF/BMP + APNG/WebP/GIF animation detection).
ImageProbeResult probe_image(std::span<const uint8_t> data);

// Pixel decode + average RGB hex color (#rrggbb).
std::string average_color_hex(std::span<const uint8_t> data, uint64_t max_pixels = 0);

// Full decode (PNG/JPEG/WebP/BMP/GIF) -> optional crop -> optional resize -> encode (PNG/JPEG/WebP).
ProcessResult process_image(std::span<const uint8_t> input, const ProcessOptions& options);

}  // namespace luker::native::image
