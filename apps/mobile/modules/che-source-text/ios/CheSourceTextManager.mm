#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface CheSourceTextManager : RCTViewManager
@end

@implementation CheSourceTextManager

RCT_EXPORT_MODULE(CheSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface CheSourceTextRunManager : RCTViewManager
@end

@implementation CheSourceTextRunManager

RCT_EXPORT_MODULE(CheSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
