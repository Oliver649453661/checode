import { assert, describe, it } from "vite-plus/test";

import { createModifierPairTracker, resolveRawVirtualKey } from "./GlobalShiftShortcutWorker.ts";

const RI_KEY_MAKE = 0;
const RI_KEY_BREAK = 1;
const RI_KEY_E0 = 2;

describe("GlobalShiftShortcutWorker raw-input modifier state machine", () => {
  it("resolves left/right Shift, Control, Alt, and Meta virtual keys from RAWKEYBOARD", () => {
    assert.equal(resolveRawVirtualKey({ virtualKey: 0x10, makeCode: 0x2a, flags: 0 }), 0xa0);
    assert.equal(resolveRawVirtualKey({ virtualKey: 0x10, makeCode: 0x36, flags: 0 }), 0xa1);
    assert.equal(resolveRawVirtualKey({ virtualKey: 0x11, makeCode: 0x1d, flags: 0 }), 0xa2);
    assert.equal(
      resolveRawVirtualKey({ virtualKey: 0x11, makeCode: 0x1d, flags: RI_KEY_E0 }),
      0xa3,
    );
    assert.equal(resolveRawVirtualKey({ virtualKey: 0x12, makeCode: 0x38, flags: 0 }), 0xa4);
    assert.equal(
      resolveRawVirtualKey({ virtualKey: 0x12, makeCode: 0x38, flags: RI_KEY_E0 }),
      0xa5,
    );
    assert.equal(
      resolveRawVirtualKey({ virtualKey: 0x5b, makeCode: 0x5b, flags: RI_KEY_E0 }),
      0x5b,
    );
    assert.equal(
      resolveRawVirtualKey({ virtualKey: 0x5c, makeCode: 0x5c, flags: RI_KEY_E0 }),
      0x5c,
    );
  });

  it("fires once on deliberate Left+Right Shift and suppresses rolled typing overlaps", () => {
    const onRawKey = createModifierPairTracker("shift");
    // Deliberate Left+Right Shift press.
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x2a, flags: RI_KEY_MAKE }));
    assert.isTrue(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_MAKE }));
    // Auto-repeat while held must not re-fire.
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_MAKE }));
    // Release both.
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_BREAK }));
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x2a, flags: RI_KEY_BREAK }));

    // Typing a letter between overlapping shifts suppresses the trigger.
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x2a, flags: RI_KEY_MAKE }));
    assert.isFalse(onRawKey({ virtualKey: 0x41, makeCode: 0x1e, flags: RI_KEY_MAKE })); // 'A'
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_MAKE }));
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x2a, flags: RI_KEY_BREAK }));
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_BREAK }));

    // After both keys release, the next clean pair triggers again.
    assert.isFalse(onRawKey({ virtualKey: 0x10, makeCode: 0x36, flags: RI_KEY_MAKE }));
    assert.isTrue(onRawKey({ virtualKey: 0x10, makeCode: 0x2a, flags: RI_KEY_MAKE }));
  });

  it("uses verifyKeyDown only on candidate triggers to recover from missed UAC/lock key-ups", () => {
    let verifyCalls = 0;
    let leftPhysicallyDown = false;
    const onRawKey = createModifierPairTracker("control", (vk) => {
      verifyCalls += 1;
      return vk === 0xa2 ? leftPhysicallyDown : true;
    });

    // Left Control pressed, then key-up lost during lock screen.
    assert.isFalse(onRawKey({ virtualKey: 0x11, makeCode: 0x1d, flags: RI_KEY_MAKE }));
    assert.equal(verifyCalls, 0);

    // Later Right Control pressed alone; OS verify says Left Control is actually up.
    assert.isFalse(onRawKey({ virtualKey: 0x11, makeCode: 0x1d, flags: RI_KEY_E0 }));
    assert.equal(verifyCalls, 2);

    // Pressing Left Control now genuinely fires both.
    leftPhysicallyDown = true;
    assert.isTrue(onRawKey({ virtualKey: 0x11, makeCode: 0x1d, flags: RI_KEY_MAKE }));
  });
});
