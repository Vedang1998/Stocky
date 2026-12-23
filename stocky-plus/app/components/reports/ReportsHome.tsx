export type ReportGroupList = Array<{
  name: string;
  reports: Array<{ id: string; title: string; description: string }>;
}>;

/** The Reports home: every report, grouped, as cards that fit a phone. */
export function ReportsHome({ groups }: { groups: ReportGroupList }) {
  return (
    <s-page heading="Reports" inlineSize="large">
      {groups
        .filter((group) => group.reports.length > 0)
        .map((group) => (
          <s-section key={group.name} heading={group.name}>
            <s-query-container>
              <s-grid
                gap="base"
                gridTemplateColumns="@container (inline-size > 700px) 1fr 1fr, 1fr"
              >
                {group.reports.map((report) => (
                  <s-clickable
                    key={report.id}
                    href={`/app/reports/${report.id}`}
                    border="base"
                    borderRadius="base"
                    padding="base"
                    accessibilityLabel={report.title}
                  >
                    <s-stack direction="block" gap="small-300">
                      <s-text type="strong">{report.title}</s-text>
                      <s-text color="subdued">{report.description}</s-text>
                    </s-stack>
                  </s-clickable>
                ))}
              </s-grid>
            </s-query-container>
          </s-section>
        ))}

      <s-section slot="aside" heading="Where the numbers come from">
        <s-paragraph>
          Reports are calculated from your Shopify orders, products and
          inventory levels, in your store&apos;s time zone and currency. Every
          report downloads as a CSV file with the filters and sort order you
          see.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}
