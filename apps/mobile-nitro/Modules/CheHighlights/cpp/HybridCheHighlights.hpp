#pragma once

#include <CheHighlights/HybridCheHighlightsSpec.hpp>

namespace margelo::nitro::app::chehighlights {

class HybridCheHighlights : public HybridCheHighlightsSpec {
public:
  HybridCheHighlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::chehighlights
