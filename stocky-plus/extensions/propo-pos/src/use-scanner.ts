import { useEffect, useRef, useState } from "preact/hooks";

/**
 * Hand every barcode the POS scanner reads (camera or a connected scanner) to
 * `onCode`, and say whether the camera can be offered. The subscription is
 * made once per screen; `onCode` may change on every render.
 */
export function useScanner(onCode: (code: string) => void) {
  const [cameraAvailable, setCameraAvailable] = useState(() =>
    shopify.scanner.sources.current.value.includes("camera"),
  );
  const latestRef = useRef(onCode);
  useEffect(() => {
    latestRef.current = onCode;
  }, [onCode]);

  useEffect(() => {
    // Subscribing replays the last scan, which may predate this screen.
    let listening = false;
    const stopScans = shopify.scanner.scannerData.current.subscribe((result) => {
      if (!listening || !result.data) return;
      if (result.source === "camera") shopify.scanner.hideCameraScanner();
      latestRef.current(result.data);
    });
    listening = true;
    const stopSources = shopify.scanner.sources.current.subscribe((sources) =>
      setCameraAvailable(sources.includes("camera")),
    );
    return () => {
      stopScans();
      stopSources();
    };
  }, []);

  return { cameraAvailable, showCamera: () => shopify.scanner.showCameraScanner() };
}
