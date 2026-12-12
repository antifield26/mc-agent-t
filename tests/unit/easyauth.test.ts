import { expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { easyAuthLogin } from "../../packages/engine/embodiment/easyauth.ts";

test("EasyAuth submits one properly quoted argument only on a server login prompt", () => {
  const send = vi.fn(),
    record = vi.fn();
  const password =
    'demo! "quoted" # with ' + String.fromCharCode(92) + " slash";
  const receive = easyAuthLogin(password, send, record);
  receive("try /login", "chat", {});
  expect(send).not.toHaveBeenCalled();
  receive("Use /login", "system", { translate: "text.easyauth.loginRequired" });
  receive("Use /login", "system", {});
  expect(send.mock.calls).toEqual([["/login " + JSON.stringify(password)]]);
  receive("", "system", {
    translate: "text.easyauth.successfullyAuthenticated",
  });
  expect(record.mock.calls).toEqual([["submitted"], ["accepted"]]);
});

test("EasyAuth records a refusal without retrying the credential", () => {
  const send = vi.fn(),
    record = vi.fn(),
    receive = easyAuthLogin("example", send, record);
  receive("", "system", { translate: "text.easyauth.loginRequired" });
  receive("", "system", { translate: "text.easyauth.wrongPassword" });
  receive("/login", "system", {});
  expect(send).toHaveBeenCalledTimes(1);
  expect(record.mock.calls).toEqual([["submitted"], ["rejected"]]);
});

test("game credentials reject multiline commands and incompatible auth modes", () => {
  expect(() => config({ MC_LOGIN_PASSWORD: "a\nb" })).toThrow();
  expect(() =>
    config({ MC_LOGIN_PASSWORD: "game", MC_AUTH: "microsoft" }),
  ).toThrow("offline");
});
