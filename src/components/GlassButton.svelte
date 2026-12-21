<script lang="ts">
    import type { Snippet } from "svelte";
    import type { HTMLButtonAttributes } from "svelte/elements";
    import { glass } from "@/lib/liquid-glass";
    import "@/styles/glass.scss";

    interface Props extends HTMLButtonAttributes {
        children: Snippet;
        size?: "sm" | "md" | "icon";
    }

    let { children, size = "md", class: className, ...rest }: Props = $props();
</script>

<button
    type="button"
    class={["lg-surface", "lg-button", size, className]}
    use:glass={{ kind: "button" }}
    {...rest}
>
    <span data-lg-face>{@render children()}</span>
</button>
