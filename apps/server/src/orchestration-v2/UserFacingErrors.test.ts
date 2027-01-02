import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE } from "@cheche/contracts";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import {
  BACKGROUND_WORK_REFUSALS,
  dispatchErrorCode,
  userFacingDispatchErrorMessage,
} from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("keeps unknown SQL failures contextual without exposing driver text or parameters", () => {
    const cause = Object.assign(new Error("private-query-data"), { errcode: 1 });
    const error = new SqlError({ reason: classifySqliteError(cause) });
    const message = userFacingDispatchErrorMessage({
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(error),
    });

    assert.include(message, "server could not complete this database request");
    assert.include(message, "server logs");
    assert.notInclude(message, "private-query-data");
  });
});

describe("dispatchErrorCode", () => {
  it("maps background work refusals to the background_work_running code", () => {
    for (const message of Object.values(BACKGROUND_WORK_REFUSALS)) {
      assert.equal(dispatchErrorCode(message), ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE);
    }
    assert.isUndefined(dispatchErrorCode("Some other error"));
    assert.isUndefined(dispatchErrorCode(undefined));
  });
});
