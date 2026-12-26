<script lang="ts">
  // The approval link, for the phone's camera. Drawn here: the link goes
  // to no one else.
  import qrcode from 'qrcode-generator';

  let { text, label }: { text: string; label: string } = $props();
  const code = $derived.by(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const size = qr.getModuleCount();
    let path = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (qr.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
    return { size, path };
  });
</script>

<svg viewBox="-3 -3 {code.size + 6} {code.size + 6}" role="img" aria-label={label} shape-rendering="crispEdges">
  <rect x="-3" y="-3" width={code.size + 6} height={code.size + 6} fill="#fff" />
  <path d={code.path} fill="#11161D" />
</svg>

<style>
  /* Always dark on white, whatever the theme: cameras want that. */
  svg {
    width: 196px;
    height: 196px;
    border-radius: 16px;
    border: 1px solid var(--line);
  }
</style>
