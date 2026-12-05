import { assert, describe, it } from "@effect/vitest";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import { TurnAdmissionHeldError } from "./TurnAdmission.ts";
import { threadLaunchFailureMessage, userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("shows why a first send was paused instead of a generic launch failure", () => {
    assert.include(
      threadLaunchFailureMessage({ cause: new TurnAdmissionHeldError() }),
      "new turns are paused",
    );
    assert.equal(threadLaunchFailureMessage(undefined), "Failed to launch thread");
  });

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
