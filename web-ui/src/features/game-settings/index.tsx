import { Download, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { downloadBrowserSave, isLiveOnServer } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";

/**
 * Slice 1 Game Settings sheet mount.
 * Slice 4 owns `src/features/game-settings/*` and populates Rename, Branches, Extensions/Plugins,
 * Per-game SchemaForm settings, and Portraits inside this Sheet.
 */
export default function GameSettingsSheet() {
  const { info, encodedGameId, gameSettingsOpen, setGameSettingsOpen, t } = useApp();
  const deleteGame = useDeleteGame();

  if (!info || !encodedGameId) return null;
  const id = (() => {
    try { return decodeURIComponent(encodedGameId); } catch { return encodedGameId; }
  })();

  return (
    <Sheet open={gameSettingsOpen} onOpenChange={setGameSettingsOpen}>
      <SheetContent side="right" closeLabel={t("close")}>
        <SheetHeader>
          <SheetTitle>{t("adjust")}</SheetTitle>
          <SheetDescription>{id}</SheetDescription>
        </SheetHeader>

        <ScrollArea className="flex-1 px-4 py-4">
          <p className="text-xs leading-relaxed text-muted-foreground">{t("save_warning")}</p>
        </ScrollArea>

        <SheetFooter>
          <Button asChild variant="secondary" size="sm">
            <a
              href={`/games/${encodeURIComponent(id)}/save`}
              download={`${id}.json`}
              onClick={(e) => {
                if (info.publicMode && !isLiveOnServer(id)) {
                  e.preventDefault();
                  void downloadBrowserSave(id);
                }
              }}
            >
              <Download aria-hidden="true" />
              {t("download")}
            </a>
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => {
              setGameSettingsOpen(false);
              void deleteGame(id);
            }}
          >
            <Trash2 aria-hidden="true" />
            {t("delete")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
