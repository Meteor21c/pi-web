import { Suspense } from "react";
import { connection } from "next/server";
import { AppShell } from "@/components/AppShell";
import { AuthGate } from "@/components/AuthGate";
import { WebMaintenanceNotice } from "@/components/WebMaintenanceNotice";
import { I18nProvider } from "@/hooks/useI18n";

export default async function Home() {
  // Desktop sets its platform at launch, after the shared runtime is built.
  await connection();
  const showNotice = process.env.NEXT_PUBLIC_AUTH_GATE === "1" && !process.env.METEORAGENT_DESKTOP_PLATFORM;

  return (
    <Suspense>
      <I18nProvider>
        {showNotice && <WebMaintenanceNotice />}
        <AuthGate>
          <AppShell />
        </AuthGate>
      </I18nProvider>
    </Suspense>
  );
}
