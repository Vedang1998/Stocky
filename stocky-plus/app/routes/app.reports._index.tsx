import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { ReportsHome } from "../components/reports/ReportsHome";
import { REPORT_GROUPS, listReports } from "../lib/reports/registry.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await requireAdminTenant({ request });
  const reports = listReports();
  return {
    groups: REPORT_GROUPS.map((group) => ({
      name: group,
      reports: reports
        .filter((report) => report.group === group)
        .map(({ id, title, description }) => ({ id, title, description })),
    })),
  };
};

export default function Reports() {
  const { groups } = useLoaderData<typeof loader>();
  return <ReportsHome groups={groups} />;
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
