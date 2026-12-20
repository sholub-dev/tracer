import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "../ui/tooltip";
import { Composer } from "./Composer";

test("only Send or Queue can submit a draft with an attachment", () => {
  const noop = () => {};
  for (const streaming of [false, true]) {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Composer value="Check this" placeholder="" canSend streaming={streaming}
          onChange={noop} onSubmit={noop} onSteer={noop} onStop={noop} onAttach={noop}
          attachments={[{ file: new File([], "example.png"), url: "blob:example" }]} />
      </TooltipProvider>,
    );
    // A button with no type also submits its form by default.
    const submitters = html.match(/<button\b[^>]*>/g)!.filter(tag => !tag.includes('type="button"'));
    assert.equal(submitters.length, 1);
    assert.match(submitters[0], streaming ? /aria-label="Queue / : /aria-label="Send /);
  }
});
