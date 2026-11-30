#pragma once

#include <react/renderer/components/CheSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/CheSourceTextSpec/Props.h>
#include <react/renderer/components/CheSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char CheSourceTextRunComponentName[];

using CheSourceTextRunShadowNode =
    ConcreteViewShadowNode<CheSourceTextRunComponentName, CheSourceTextRunProps,
                           CheSourceTextRunEventEmitter, CheSourceTextRunState>;
} // namespace facebook::react
