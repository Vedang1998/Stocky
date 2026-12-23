import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Count } from "./Count";
import { Receive } from "./Receive";
import { StockLookup } from "./StockLookup";
import { planRefusal } from "./lookup";
import { NotIncluded } from "./stock-views";
import { TransferReceive } from "./TransferReceive";

export default async () => {
  render(<ProPo />, document.body);
};

type Screen = "menu" | "lookup" | "receive" | "count" | "transfer";

function ProPo() {
  const [screen, setScreen] = useState<Screen>("menu");
  const [refusal, setRefusal] = useState<string | null>(null);
  const back = () => setScreen("menu");

  // The menu shows at once; the app refuses every POS request anyway.
  useEffect(() => {
    void planRefusal(fetch).then(setRefusal);
  }, []);

  if (refusal !== null) {
    return (
      <s-page heading="ProPo">
        <s-scroll-box>
          <s-box padding="base">
            <NotIncluded message={refusal} />
          </s-box>
        </s-scroll-box>
      </s-page>
    );
  }
  if (screen === "lookup") return <StockLookup onBack={back} />;
  if (screen === "receive") return <Receive onBack={back} />;
  if (screen === "count") return <Count onBack={back} />;
  if (screen === "transfer") return <TransferReceive onBack={back} />;

  return (
    <s-page heading="ProPo">
      <s-scroll-box>
        <s-box padding="base">
          <s-stack direction="block" gap="base">
            <s-button variant="primary" onClick={() => setScreen("lookup")}>
              Look up stock
            </s-button>
            <s-button onClick={() => setScreen("receive")}>
              Receive a delivery
            </s-button>
            <s-button onClick={() => setScreen("transfer")}>
              Receive a transfer
            </s-button>
            <s-button onClick={() => setScreen("count")}>Count stock</s-button>
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}
