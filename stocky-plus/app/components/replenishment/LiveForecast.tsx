import { useEffect, useRef, useState, type RefObject } from "react";
import { useFetcher, useNavigate } from "react-router";
import { liveChoiceSearch, type LiveChoice } from "../../lib/replenishment/worksheet/live";
import { SHOP_SCOPE } from "../../lib/replenishment/scope";
import { useChangesLocked } from "./changes-locked";
import { DeliveryLocation, OrderResult } from "./OrderPanel";
import { LowQuantitiesWarning } from "./SalesImportNotice";
import type { WorksheetActionResult } from "./types";

export const LIVE_PATH = "/app/replenishment/live";

/** The form field a ticked row is submitted under. */
export const TICK_FIELD = "orderLineId";

type Option = { id: string; name: string };

const ALL_PRODUCTS = "all";
const OWN_PRODUCTS = "own";

function productsValue(choice: LiveChoice): string {
  if (choice.supplierId) return `supplier:${choice.supplierId}`;
  if (choice.vendor) return `vendor:${choice.vendor}`;
  return ALL_PRODUCTS;
}

function withProducts(choice: LiveChoice, value: string): LiveChoice {
  const [kind, ...rest] = value.split(":");
  const id = rest.join(":");
  return {
    scopeKey: choice.scopeKey,
    supplierId: kind === "supplier" ? id : null,
    vendor: kind === "vendor" ? id : null,
  };
}

function liveChoiceHref(choice: LiveChoice): string {
  const search = liveChoiceSearch(choice).toString();
  return search ? `${LIVE_PATH}?${search}` : LIVE_PATH;
}

/**
 * Whose stock and which products the table shows. Changing either opens the
 * newest forecast for that choice, or offers to run one.
 */
export function ForecastPicker({
  choice,
  locations,
  suppliers,
  vendors,
  ownProducts = false,
}: {
  choice: LiveChoice;
  locations: Array<{ gid: string; name: string }>;
  suppliers: Option[];
  vendors: string[];
  /** The shown forecast covers a mix of filters that is not in the list. */
  ownProducts?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(140px, 1fr))" gap="base">
      <s-select
        label="Stock at"
        details={
          locations.length > 1
            ? "For one location, ProPo starts with the sales made there. A custom worksheet can count others."
            : undefined
        }
        value={choice.scopeKey}
        onChange={(event) =>
          navigate(liveChoiceHref({ ...choice, scopeKey: event.currentTarget.value }))
        }
      >
        <s-option value={SHOP_SCOPE}>All locations together</s-option>
        {locations.map((location) => (
          <s-option key={location.gid} value={location.gid}>
            {location.name}
          </s-option>
        ))}
      </s-select>
      <s-select
        label="Products"
        value={ownProducts ? OWN_PRODUCTS : productsValue(choice)}
        onChange={(event) =>
          navigate(liveChoiceHref(withProducts(choice, event.currentTarget.value)))
        }
      >
        {ownProducts && <s-option value={OWN_PRODUCTS}>This forecast&apos;s filters</s-option>}
        <s-option value={ALL_PRODUCTS}>All products</s-option>
        {suppliers.length > 0 && (
          <s-option-group label="Supplier">
            {suppliers.map((supplier) => (
              <s-option key={supplier.id} value={`supplier:${supplier.id}`}>
                {supplier.name}
              </s-option>
            ))}
          </s-option-group>
        )}
        {vendors.length > 0 && (
          <s-option-group label="Vendor">
            {vendors.map((vendor) => (
              <s-option key={vendor} value={`vendor:${vendor}`}>
                {vendor}
              </s-option>
            ))}
          </s-option-group>
        )}
      </s-select>
    </s-grid>
  );
}

/** The fields that tell "Run forecast" which location and products to plan. */
export function ChoiceFields({ choice }: { choice: LiveChoice }) {
  return (
    <>
      {[...liveChoiceSearch(choice)].map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

type TickBox = HTMLElement & { checked: boolean; value: string };

function tickBoxes(form: HTMLFormElement): TickBox[] {
  return [...form.querySelectorAll<TickBox>("s-checkbox")];
}

function tickedLineIds(form: HTMLFormElement | null): string[] {
  if (!form) return [];
  const values = new FormData(form).getAll(TICK_FIELD);
  return [...new Set(values.filter((value): value is string => typeof value === "string"))];
}

/**
 * "Create purchase orders" for the ticked rows: one draft per supplier of the
 * ticked rows. The tick boxes live in `ticks`, a form around the rows.
 */
export function TickedOrderBar({
  ticks,
  destination,
  locations,
  lowQuantities,
  rowsKey,
}: {
  ticks: RefObject<HTMLFormElement | null>;
  destination: { gid: string; name: string } | null;
  locations: Array<{ gid: string; name: string }>;
  /** The forecast was run before all orders were in. */
  lowQuantities: boolean;
  /** Changes whenever the rows on the page change, so the count is read again. */
  rowsKey: string;
}) {
  const fetcher = useFetcher<WorksheetActionResult>();
  const locked = useChangesLocked();
  const [ticked, setTicked] = useState(0);
  const [locationGid, setLocationGid] = useState(destination?.gid ?? locations[0]?.gid ?? "");
  const result = fetcher.data?.intent === "createOrders" ? fetcher.data : null;
  const busy = fetcher.state !== "idle";
  const message = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const form = ticks.current;
    if (!form) return;
    const count = () => setTicked(tickedLineIds(form).length);
    // Each row has a tick box in the table and one in the phone card, only one
    // of them visible. Keep the pair equal so a resize never hides a tick.
    const onChange = (event: Event) => {
      const changed = event.target as TickBox;
      for (const box of tickBoxes(form)) {
        if (box !== changed && box.value === changed.value) box.checked = changed.checked;
      }
      count();
    };
    count();
    form.addEventListener("change", onChange, true);
    return () => form.removeEventListener("change", onChange, true);
  }, [ticks, rowsKey]);

  // Rows that went on an order are locked; clear every tick after a success
  // and let the change listener count again.
  useEffect(() => {
    const form = ticks.current;
    if (fetcher.state !== "idle" || !result?.ok || !form) return;
    for (const box of tickBoxes(form)) box.checked = false;
    form.dispatchEvent(new Event("change"));
  }, [fetcher.state, result, ticks]);

  // The answer can land below the fold on a phone.
  useEffect(() => {
    if (result) message.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [result]);

  const create = () => {
    const form = new FormData();
    form.set("intent", "createOrders");
    form.set("locationGid", locationGid);
    for (const lineId of tickedLineIds(ticks.current)) form.append(TICK_FIELD, lineId);
    fetcher.submit(form, { method: "post" });
  };

  return (
    <s-stack direction="block" gap="base">
      {lowQuantities && <LowQuantitiesWarning />}
      <s-grid
        gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))"
        gap="base"
        alignItems="end"
      >
        <DeliveryLocation
          destination={destination}
          locations={locations}
          value={locationGid}
          onChange={setLocationGid}
        />
        <s-button
          variant="primary"
          {...(ticked === 0 || busy || locked || !locationGid ? { disabled: true } : {})}
          {...(busy ? { loading: true } : {})}
          onClick={create}
        >
          {ticked === 0
            ? "Tick rows to order"
            : `Create purchase orders for ${ticked.toLocaleString("en-US")} ticked ${ticked === 1 ? "row" : "rows"}`}
        </s-button>
      </s-grid>
      <div ref={message}>
        <OrderResult result={result} lowQuantities={lowQuantities} />
      </div>
    </s-stack>
  );
}
