import { Download, Laptop, Smartphone } from "lucide-react";

/** Files from here are counted by GitHub. Updates of installed apps come from elsewhere, so they do not count. */
const LATEST = "https://github.com/sai1169/fennec/releases/latest/download";

export type DownloadTarget = "mac" | "android";

export const DOWNLOADS: Record<
  DownloadTarget,
  { name: string; href: string; needs: string; icon: typeof Laptop; steps: string[] }
> = {
  mac: {
    name: "Mac",
    href: `${LATEST}/Fennec-macOS.dmg`,
    needs: "Macs with an Apple chip (M1 or newer), macOS 14.2 or later",
    icon: Laptop,
    steps: [
      "Open the downloaded file and drag Fennec into Applications.",
      "Open Fennec. macOS says it can't check the app. Click Done.",
      "Go to System Settings → Privacy & Security, scroll down and click Open Anyway.",
    ],
  },
  android: {
    name: "Android",
    href: `${LATEST}/Fennec-Android.apk`,
    needs: "Android 6 or later",
    icon: Smartphone,
    steps: [
      "Open the downloaded file.",
      "If your phone asks, allow your browser to install apps.",
      "Tap Install. Google may scan the app first, so give it a minute.",
    ],
  },
};

export function InstallSteps({ target }: { target: DownloadTarget }) {
  return (
    <ol className="space-y-3 text-left text-[14px] leading-relaxed text-[var(--ink-secondary)]">
      {DOWNLOADS[target].steps.map((text, i) => (
        <li key={text} className="flex gap-3">
          <span className="mt-px flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/[0.07] text-[12.5px] text-[var(--ink-primary)]">
            {i + 1}
          </span>
          {text}
        </li>
      ))}
    </ol>
  );
}

export function LandingDownloads({ onLaunchWebApp }: { onLaunchWebApp: () => void }) {
  return (
    <section id="downloads" className="mt-20 scroll-mt-10">
      <h2 className="font-editorial text-[30px] font-normal tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[36px]">
        Download once. It updates itself.
      </h2>
      <p className="mt-2 text-[15px] text-[var(--ink-secondary)]">
        New versions install on their own, never while you are recording.
      </p>

      <div className="mt-7 grid gap-4 md:grid-cols-2">
        {(Object.keys(DOWNLOADS) as DownloadTarget[]).map((target) => {
          const { name, href, needs, icon: Icon } = DOWNLOADS[target];
          return (
            <div key={target} className="flex flex-col rounded-2xl border border-[var(--hairline-strong)] bg-[#12110F] p-6">
              <h3 className="flex items-center gap-2.5 text-[19px] font-medium text-[var(--ink-primary)]">
                <Icon className="h-5 w-5 text-[var(--accent-brass)]" />
                {name}
              </h3>
              <p className="mt-1.5 mb-5 text-[13px] text-[var(--ink-secondary)]">{needs}</p>
              <InstallSteps target={target} />
              <div className="mt-auto pt-6">
                <a
                  href={href}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--ink-primary)] px-4 py-3 text-[14px] font-semibold text-[#0B0A09] transition hover:opacity-90"
                >
                  <Download className="h-4 w-4" />
                  Download for {name}
                </a>
              </div>
            </div>
          );
        })}
      </div>

      <p className="mt-5 text-[13.5px] text-[var(--ink-secondary)]">
        On something else?{" "}
        <button type="button" onClick={onLaunchWebApp} className="text-[var(--ink-primary)] underline decoration-white/25 underline-offset-4">
          Use it in your browser
        </button>{" "}
        or try the{" "}
        <a href="/downloads/Fennec-Windows-Setup.zip" download className="text-[var(--ink-primary)] underline decoration-white/25 underline-offset-4">
          early Windows version
        </a>
        .
      </p>
    </section>
  );
}
