<script lang="ts">
    import { onMount } from "svelte";
    import Icon from "@iconify/svelte";
    import GlassButton from "./GlassButton.svelte";

    const KEY = "\u{1090C}theme";

    let isDark = $state(false);

    onMount(() => {
        // Check initial theme
        isDark = document.documentElement.classList.contains("dark");
    });

    function toggleTheme() {
        isDark = !isDark;
        if (isDark) {
            document.documentElement.classList.add("dark");
        } else {
            document.documentElement.classList.remove("dark");
        }
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(KEY, isDark ? "dark" : "light");
        }
    }
</script>

<GlassButton
    size="icon"
    onclick={toggleTheme}
    aria-label={isDark ? "Change to light mode" : "Change to dark mode"}
>
    {#if isDark}
        <Icon icon="mingcute:sun-fill" width={20} height={20} />
    {:else}
        <Icon icon="mingcute:moon-fill" width={20} height={20} />
    {/if}
</GlassButton>
