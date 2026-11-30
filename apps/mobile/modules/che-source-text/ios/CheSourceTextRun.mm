#import "CheSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "CheSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/CheSourceTextSpec/Props.h>
#import <react/renderer/components/CheSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface CheSourceTextRun () <RCTT3SourceTextRunViewProtocol>

@end

@implementation CheSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      CheSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const CheSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<CheSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<CheSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> CheSourceTextRunCls(void) {
  return CheSourceTextRun.class;
}

@end
