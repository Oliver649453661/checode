import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { deriveProjectIdentity } from "../projectIdentity";
import { ProjectMonogram } from "./ProjectMonogram";

describe("ProjectMonogram", () => {
  it("preserves the theme CSS hook, per-project color class, and subtle bordered gradient tile", () => {
    const identity = deriveProjectIdentity("Che_work");
    const html = renderToStaticMarkup(
      <ProjectMonogram text={identity.monogram} color={identity.color} />,
    );

    expect(identity.monogram).toBe("CW");
    expect(html).toContain('data-slot="project-monogram"');
    expect(html).toContain("linearGradient");
    expect(html).toContain('stroke-opacity="0.34"');
    expect(html).not.toContain("spacingAndGlyphs");
    expect(html).not.toContain("textLength");
    expect(html).toContain(">CW</text>");
  });

  it("scales typography cleanly across single, wide Latin, standard pair, and CJK monograms", () => {
    const single = renderToStaticMarkup(<ProjectMonogram text="C" color="blue" />);
    const widePair = renderToStaticMarkup(<ProjectMonogram text="CW" color="amber" />);
    const standardPair = renderToStaticMarkup(<ProjectMonogram text="T3" color="violet" />);
    const singleCjk = renderToStaticMarkup(<ProjectMonogram text="果" color="emerald" />);
    const dualCjk = renderToStaticMarkup(<ProjectMonogram text="果蝇" color="emerald" />);

    expect(single).toContain('font-size="8.5"');
    expect(widePair).toContain('font-size="6.35"');
    expect(standardPair).toContain('font-size="6.8"');
    expect(singleCjk).toContain('font-size="8.2"');
    expect(dualCjk).toContain('font-size="5.8"');

    expect(widePair).toContain("text-amber-600");
    expect(standardPair).toContain("text-violet-600");
    expect(singleCjk).toContain("text-emerald-600");
  });
});
