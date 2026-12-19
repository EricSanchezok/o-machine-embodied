package dev.omachine.packupdater.fabric;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.AbstractButton;
import net.minecraft.client.gui.narration.NarrationElementOutput;
import net.minecraft.network.chat.Component;

/**
 * Custom-painted dark-obsidian pill button displayed at the top-right of the Minecraft 1.21.4
 * Title Screen whenever a newer Companion SMP release is available.
 */
public final class UpdatePillButton extends AbstractButton {
    private static final int BG_IDLE = 0xE0101826;
    private static final int BG_HOVER = 0xF016253A;
    private static final int BORDER_IDLE = 0xFF2DD4BF;
    private static final int BORDER_HOVER = 0xFF38BDF8;
    private static final int DOT_EMERALD = 0xFF10B981;
    private static final int TEXT_PRIMARY = 0xFFF8FAFC;

    private final Runnable onClick;

    public UpdatePillButton(int x, int y, int width, int height, Component message, Runnable onClick) {
        super(x, y, width, height, message);
        this.onClick = onClick;
    }

    @Override
    public void onPress() {
        if (onClick != null) {
            onClick.run();
        }
    }

    @Override
    protected void renderWidget(GuiGraphics graphics, int mouseX, int mouseY, float partialTick) {
        int x = getX();
        int y = getY();
        int w = getWidth();
        int h = getHeight();
        boolean hovered = isHoveredOrFocused();

        // Dark obsidian card fill + luminous teal/sky hairline border
        graphics.fill(x, y, x + w, y + h, hovered ? BG_HOVER : BG_IDLE);
        int border = hovered ? BORDER_HOVER : BORDER_IDLE;
        graphics.fill(x, y, x + w, y + 1, border);
        graphics.fill(x, y + h - 1, x + w, y + h, border);
        graphics.fill(x, y, x + 1, y + h, border);
        graphics.fill(x + w - 1, y, x + w, y + h, border);

        // Luminous emerald indicator dot
        int dotY = y + (h - 4) / 2;
        graphics.fill(x + 7, dotY, x + 11, dotY + 4, DOT_EMERALD);

        Font font = Minecraft.getInstance().font;
        int textX = x + 16;
        int textY = y + (h - font.lineHeight) / 2 + 1;
        graphics.drawString(font, getMessage(), textX, textY, TEXT_PRIMARY, true);
    }

    @Override
    protected void updateWidgetNarration(NarrationElementOutput narration) {
        defaultButtonNarrationText(narration);
    }
}
