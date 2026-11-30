#pragma once

#include "HybridCheHighlightsSpec.hpp"

namespace margelo::nitro::chehighlights {

class HybridCheHighlights : public HybridCheHighlightsSpec {
public:
  HybridCheHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::chehighlights
