#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>

// Decode a single, oriented and downsampled frame. Do not propagate source
// metadata (in particular location) into the JPEG returned to a browser.
size_t meridian_thumbnail(const char *path, unsigned edge, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
        if (!source) return 0;
        NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
        uint64_t w = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongLongValue];
        uint64_t h = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongLongValue];
        if (!w || !h || w > 65535 || h > 65535 || w * h > 100000000) {
            CFRelease(source);
            return 0;
        }
        NSDictionary *options = @{
            (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(edge),
            (__bridge NSString *)kCGImageSourceShouldCacheImmediately: @YES
        };
        CGImageRef frame = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
        CFRelease(source);
        if (!frame) return 0;
        NSMutableData *bytes = [NSMutableData data];
        CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)bytes, CFSTR("public.jpeg"), 1, NULL);
        if (!dest) {
            CGImageRelease(frame);
            return 0;
        }
        NSDictionary *settings = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(edge > 480 ? 0.86 : 0.74)};
        CGImageDestinationAddImage(dest, frame, (__bridge CFDictionaryRef)settings);
        CGImageRelease(frame);
        BOOL ok = CGImageDestinationFinalize(dest);
        CFRelease(dest);
        if (!ok || bytes.length > capacity) return 0;
        memcpy(out, bytes.bytes, bytes.length);
        return bytes.length;
    }
}
