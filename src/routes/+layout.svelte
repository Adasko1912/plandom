<script>
  import '../app.css';
  import { initializeLocale } from '#lib/i18n/index.ts';
  onMount(initializeLocale);
  import { onMount } from 'svelte';
  import { themePreference } from '#lib/stores/theme.ts';
  import DeploymentNotice from '#lib/components/DeploymentNotice.svelte';
  let { children } = $props();
</script>

{@render children()}
<DeploymentNotice />
