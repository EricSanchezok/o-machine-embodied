package dev.omachine.updater.ui;

import java.awt.BasicStroke;
import java.awt.Color;
import java.awt.Cursor;
import java.awt.Dimension;
import java.awt.Font;
import java.awt.FontMetrics;
import java.awt.GradientPaint;
import java.awt.Graphics;
import java.awt.Graphics2D;
import java.awt.Insets;
import java.awt.LinearGradientPaint;
import java.awt.Rectangle;
import java.awt.RenderingHints;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.awt.geom.Arc2D;
import java.awt.geom.Ellipse2D;
import java.awt.geom.Path2D;
import java.awt.geom.Point2D;
import java.awt.geom.RoundRectangle2D;
import java.util.function.IntConsumer;
import javax.swing.BorderFactory;
import javax.swing.DefaultListCellRenderer;
import javax.swing.JButton;
import javax.swing.JComboBox;
import javax.swing.JComponent;
import javax.swing.JLabel;
import javax.swing.JList;
import javax.swing.JPanel;
import javax.swing.SwingConstants;
import javax.swing.plaf.basic.BasicComboBoxUI;
import javax.swing.plaf.basic.BasicComboPopup;
import javax.swing.plaf.basic.BasicScrollBarUI;
import javax.swing.plaf.basic.ComboPopup;

/**
 * Custom-painted HiDPI Java2D widgets for the dark-obsidian O-Machine updater interface.
 */
public final class CustomComponents {
    private CustomComponents() {}

    /**
     * Vector O-Machine Oracle Ring emblem (double luminous orbital arc + central oracle node).
     */
    public static final class OracleRingLogo extends JComponent {
        public OracleRingLogo() {
            setPreferredSize(new Dimension(42, 42));
            setMinimumSize(new Dimension(42, 42));
            setMaximumSize(new Dimension(42, 42));
            setOpaque(false);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);

            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D bg = new RoundRectangle2D.Double(1, 1, w - 2, h - 2, 12, 12);
            g2.setPaint(new GradientPaint(0, 0, new Color(0x16, 0x22, 0x36), w, h, new Color(0x0D, 0x13, 0x20)));
            g2.fill(bg);
            g2.setColor(Theme.BORDER_STRONG);
            g2.setStroke(new BasicStroke(1.1f));
            g2.draw(bg);

            // Outer glowing ring
            LinearGradientPaint ringGrad = new LinearGradientPaint(
                    new Point2D.Float(6, 6),
                    new Point2D.Float(w - 6, h - 6),
                    new float[]{0f, 0.55f, 1f},
                    new Color[]{Theme.ACCENT_TEAL, Theme.ACCENT_SKY, Theme.ACCENT_INDIGO}
            );
            g2.setPaint(ringGrad);
            g2.setStroke(new BasicStroke(2.6f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
            g2.draw(new Arc2D.Double(9, 9, w - 18, h - 18, 25, 290, Arc2D.OPEN));

            // Inner subtle ring
            g2.setColor(new Color(0x38, 0xBD, 0xF8, 110));
            g2.setStroke(new BasicStroke(1.3f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
            g2.draw(new Arc2D.Double(14.5, 14.5, w - 29, h - 29, 200, 220, Arc2D.OPEN));

            // Oracle core node
            g2.setColor(Theme.ACCENT_TEAL);
            g2.fill(new Ellipse2D.Double(w / 2.0 - 3.3, h / 2.0 - 3.3, 6.6, 6.6));
            g2.setColor(Color.WHITE);
            g2.fill(new Ellipse2D.Double(w / 2.0 - 1.3, h / 2.0 - 1.3, 2.6, 2.6));

            g2.dispose();
        }
    }

    /**
     * Atmospheric obsidian root canvas with subtle top radial halo.
     */
    public static final class ObsidianCanvas extends JPanel {
        public ObsidianCanvas() {
            setOpaque(true);
            setBackground(Theme.BG_CANVAS);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            g2.setPaint(new GradientPaint(0, 0, Theme.BG_TOP_GLOW, 0, Math.min(240, h), Theme.BG_CANVAS));
            g2.fillRect(0, 0, w, h);
            g2.dispose();
        }
    }

    /**
     * Elevated dark-slate card with rounded corners and top specular rim highlight.
     */
    public static class RoundedCard extends JPanel {
        private final int radius;
        private Color fillColor;
        private Color borderColor;

        public RoundedCard(int radius) {
            this(radius, Theme.BG_CARD, Theme.BORDER_SUBTLE);
        }

        public RoundedCard(int radius, Color fillColor, Color borderColor) {
            this.radius = radius;
            this.fillColor = fillColor;
            this.borderColor = borderColor;
            setOpaque(false);
        }

        public void setCardColors(Color fill, Color border) {
            this.fillColor = fill;
            this.borderColor = border;
            repaint();
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D shape = new RoundRectangle2D.Double(0.5, 0.5, w - 1.0, h - 1.0, radius, radius);
            g2.setColor(fillColor);
            g2.fill(shape);

            // Subtle top inner sheen
            g2.setClip(shape);
            g2.setColor(Theme.RIM_HIGHLIGHT);
            g2.drawLine(radius / 2, 1, w - radius / 2, 1);
            g2.setClip(null);

            g2.setColor(borderColor);
            g2.setStroke(new BasicStroke(1.0f));
            g2.draw(shape);
            g2.dispose();
            super.paintComponent(g);
        }
    }

    /**
     * Crisp capsule pill badge for version transitions, file categories, and summary counters.
     */
    public static final class PillBadge extends JLabel {
        private Color pillBg;
        private Color pillBorder;

        public PillBadge(String text, Color fg, Color bg, Color border) {
            super(text, SwingConstants.CENTER);
            this.pillBg = bg;
            this.pillBorder = border;
            setForeground(fg);
            setFont(Theme.FONT_BADGE);
            setOpaque(false);
            setBorder(BorderFactory.createEmptyBorder(3, 10, 3, 10));
        }

        public void setStyle(String text, Color fg, Color bg, Color border) {
            setText(text);
            setForeground(fg);
            this.pillBg = bg;
            this.pillBorder = border;
            revalidate();
            repaint();
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D pill = new RoundRectangle2D.Double(0.5, 0.5, w - 1.0, h - 1.0, h - 1.0, h - 1.0);
            g2.setColor(pillBg);
            g2.fill(pill);
            g2.setColor(pillBorder);
            g2.setStroke(new BasicStroke(1.0f));
            g2.draw(pill);
            g2.dispose();
            super.paintComponent(g);
        }
    }

    /**
     * Luminous gradient primary action button with hover glow and emerald completion state.
     */
    public static final class GradientButton extends JButton {
        private boolean hovered;
        private boolean pressed;
        private boolean successStyle;

        public GradientButton(String text) {
            super(text);
            setFont(Theme.FONT_BUTTON);
            setForeground(Color.WHITE);
            setOpaque(false);
            setContentAreaFilled(false);
            setBorderPainted(false);
            setFocusPainted(false);
            setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
            setMargin(new Insets(10, 22, 10, 22));
            addMouseListener(new MouseAdapter() {
                @Override
                public void mouseEntered(MouseEvent e) {
                    hovered = true;
                    repaint();
                }

                @Override
                public void mouseExited(MouseEvent e) {
                    hovered = false;
                    pressed = false;
                    repaint();
                }

                @Override
                public void mousePressed(MouseEvent e) {
                    pressed = true;
                    repaint();
                }

                @Override
                public void mouseReleased(MouseEvent e) {
                    pressed = false;
                    repaint();
                }
            });
        }

        public void setSuccessStyle(boolean successStyle) {
            this.successStyle = successStyle;
            repaint();
        }

        @Override
        public Dimension getPreferredSize() {
            FontMetrics fm = getFontMetrics(getFont());
            int w = Math.max(152, fm.stringWidth(getText()) + 44);
            return new Dimension(w, 40);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D rr = new RoundRectangle2D.Double(0.5, 0.5, w - 1.0, h - 1.0, 12, 12);

            if (!isEnabled() && !successStyle) {
                g2.setColor(new Color(0x1E, 0x29, 0x3B));
                g2.fill(rr);
                g2.setColor(Theme.BORDER_STRONG);
                g2.draw(rr);
            } else if (successStyle) {
                g2.setPaint(new GradientPaint(0, 0, Theme.BTN_OK_START, w, h, Theme.BTN_OK_END));
                g2.fill(rr);
            } else {
                LinearGradientPaint gp = new LinearGradientPaint(
                        new Point2D.Float(0, 0),
                        new Point2D.Float(w, h),
                        new float[]{0f, 0.52f, 1f},
                        new Color[]{Theme.BTN_GRAD_START, Theme.BTN_GRAD_MID, Theme.BTN_GRAD_END}
                );
                g2.setPaint(gp);
                g2.fill(rr);
                if (hovered && !pressed) {
                    g2.setColor(new Color(255, 255, 255, 26));
                    g2.fill(rr);
                } else if (pressed) {
                    g2.setColor(new Color(0, 0, 0, 32));
                    g2.fill(rr);
                }
                g2.setColor(new Color(255, 255, 255, 55));
                g2.drawLine(12, 1, w - 12, 1);
            }

            g2.setFont(getFont());
            g2.setColor(isEnabled() || successStyle ? Color.WHITE : Theme.TEXT_MUTED);
            FontMetrics fm = g2.getFontMetrics();
            int tx = (w - fm.stringWidth(getText())) / 2;
            int ty = (h - fm.getHeight()) / 2 + fm.getAscent();
            g2.drawString(getText(), tx, ty);
            g2.dispose();
        }
    }

    /**
     * Secondary ghost pill button for Browse, Mirror, and Open Folder actions.
     */
    public static final class GhostButton extends JButton {
        private boolean hovered;
        private final int heightPx;

        public GhostButton(String text) {
            this(text, 34);
        }

        public GhostButton(String text, int heightPx) {
            super(text);
            this.heightPx = heightPx;
            setFont(Theme.FONT_BODY_BOLD);
            setForeground(Theme.TEXT_PRIMARY);
            setOpaque(false);
            setContentAreaFilled(false);
            setBorderPainted(false);
            setFocusPainted(false);
            setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
            addMouseListener(new MouseAdapter() {
                @Override
                public void mouseEntered(MouseEvent e) {
                    hovered = true;
                    repaint();
                }

                @Override
                public void mouseExited(MouseEvent e) {
                    hovered = false;
                    repaint();
                }
            });
        }

        @Override
        public Dimension getPreferredSize() {
            FontMetrics fm = getFontMetrics(getFont());
            return new Dimension(fm.stringWidth(getText()) + 24, heightPx);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D rr = new RoundRectangle2D.Double(0.5, 0.5, w - 1.0, h - 1.0, 10, 10);
            g2.setColor(hovered && isEnabled() ? Theme.BG_INPUT_HOVER : Theme.BG_INPUT);
            g2.fill(rr);
            g2.setColor(hovered && isEnabled() ? Theme.ACCENT_SKY : Theme.BORDER_STRONG);
            g2.setStroke(new BasicStroke(1.0f));
            g2.draw(rr);

            g2.setFont(getFont());
            g2.setColor(isEnabled() ? getForeground() : Theme.TEXT_MUTED);
            FontMetrics fm = g2.getFontMetrics();
            int tx = (w - fm.stringWidth(getText())) / 2;
            int ty = (h - fm.getHeight()) / 2 + fm.getAscent();
            g2.drawString(getText(), tx, ty);
            g2.dispose();
        }
    }

    /**
     * Two-option sleek segmented pill toggle (used for Language switch and Changes/Changelog tabs).
     */
    public static final class SegmentedToggle extends JComponent {
        private String leftLabel;
        private String rightLabel;
        private int selectedIndex;
        private final IntConsumer onChange;
        private final int heightPx;

        public SegmentedToggle(String left, String right, int initialIndex, int heightPx, IntConsumer onChange) {
            this.leftLabel = left;
            this.rightLabel = right;
            this.selectedIndex = initialIndex;
            this.heightPx = heightPx;
            this.onChange = onChange;
            setOpaque(false);
            setFont(Theme.FONT_BADGE);
            setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
            addMouseListener(new MouseAdapter() {
                @Override
                public void mouseClicked(MouseEvent e) {
                    int next = e.getX() < getWidth() / 2 ? 0 : 1;
                    if (next != selectedIndex) {
                        selectedIndex = next;
                        repaint();
                        if (onChange != null) {
                            onChange.accept(selectedIndex);
                        }
                    }
                }
            });
        }

        public void setLabels(String left, String right) {
            this.leftLabel = left;
            this.rightLabel = right;
            revalidate();
            repaint();
        }

        public void setSelectedIndex(int idx) {
            this.selectedIndex = idx;
            repaint();
        }

        public int selectedIndex() {
            return selectedIndex;
        }

        @Override
        public Dimension getPreferredSize() {
            FontMetrics fm = getFontMetrics(getFont());
            int half = Math.max(fm.stringWidth(leftLabel), fm.stringWidth(rightLabel)) + 22;
            return new Dimension(half * 2 + 6, heightPx);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D track = new RoundRectangle2D.Double(0.5, 0.5, w - 1.0, h - 1.0, 10, 10);
            g2.setColor(Theme.BG_CARD_INNER);
            g2.fill(track);
            g2.setColor(Theme.BORDER_SUBTLE);
            g2.draw(track);

            int pad = 3;
            int halfW = (w - pad * 2) / 2;
            int activeX = selectedIndex == 0 ? pad : pad + halfW;
            RoundRectangle2D knob = new RoundRectangle2D.Double(activeX, pad, halfW, h - pad * 2, 8, 8);
            g2.setColor(Theme.BG_INPUT_HOVER);
            g2.fill(knob);
            g2.setColor(Theme.BORDER_STRONG);
            g2.draw(knob);

            g2.setFont(getFont());
            FontMetrics fm = g2.getFontMetrics();
            int ty = (h - fm.getHeight()) / 2 + fm.getAscent();

            g2.setColor(selectedIndex == 0 ? Theme.TEXT_PRIMARY : Theme.TEXT_SECONDARY);
            g2.drawString(leftLabel, pad + (halfW - fm.stringWidth(leftLabel)) / 2, ty);

            g2.setColor(selectedIndex == 1 ? Theme.TEXT_PRIMARY : Theme.TEXT_SECONDARY);
            g2.drawString(rightLabel, pad + halfW + (halfW - fm.stringWidth(rightLabel)) / 2, ty);
            g2.dispose();
        }
    }

    /**
     * Smooth gradient progress bar with indeterminate shimmer mode.
     */
    public static final class GradientProgressBar extends JComponent {
        private double value = 0.0;
        private boolean indeterminate = false;
        private boolean success = false;
        private float shimmerPhase = 0f;

        public GradientProgressBar() {
            setPreferredSize(new Dimension(200, 10));
            setMinimumSize(new Dimension(80, 10));
            setOpaque(false);
        }

        public void setProgress(double fraction) {
            this.indeterminate = false;
            this.value = Math.max(0.0, Math.min(1.0, fraction));
            repaint();
        }

        public void setIndeterminate(boolean indeterminate) {
            this.indeterminate = indeterminate;
            repaint();
        }

        public void setSuccess(boolean success) {
            this.success = success;
            repaint();
        }

        public void advanceShimmer() {
            shimmerPhase = (shimmerPhase + 0.04f) % 1.0f;
            repaint();
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            int w = getWidth();
            int h = getHeight();
            RoundRectangle2D track = new RoundRectangle2D.Double(0, 0, w, h, h, h);
            g2.setColor(new Color(0x1B, 0x25, 0x38));
            g2.fill(track);

            g2.setClip(track);
            if (indeterminate) {
                int barW = Math.max(60, w / 3);
                int startX = (int) ((w + barW) * shimmerPhase) - barW;
                g2.setPaint(new GradientPaint(startX, 0, Theme.ACCENT_TEAL, startX + barW, 0, Theme.ACCENT_SKY));
                g2.fill(new RoundRectangle2D.Double(startX, 0, barW, h, h, h));
            } else if (value > 0.001) {
                double fillW = Math.max(h, w * value);
                if (success) {
                    g2.setPaint(new GradientPaint(0, 0, Theme.BTN_OK_START, (float) fillW, 0, Theme.EMERALD));
                } else {
                    g2.setPaint(new LinearGradientPaint(
                            new Point2D.Float(0, 0),
                            new Point2D.Float(Math.max(1f, (float) w), 0),
                            new float[]{0f, 0.55f, 1f},
                            new Color[]{Theme.ACCENT_TEAL, Theme.ACCENT_SKY, Theme.ACCENT_INDIGO}
                    ));
                }
                g2.fill(new RoundRectangle2D.Double(0, 0, fillW, h, h, h));
            }
            g2.dispose();
        }
    }

    /**
     * Crisp vector shield icon for the user-data protection bar.
     */
    public static final class ShieldIcon extends JComponent {
        private final Color color;

        public ShieldIcon(Color color) {
            this.color = color;
            setPreferredSize(new Dimension(16, 16));
            setMinimumSize(new Dimension(16, 16));
            setMaximumSize(new Dimension(16, 16));
            setOpaque(false);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            Path2D shield = new Path2D.Double();
            shield.moveTo(8, 1.5);
            shield.lineTo(13.5, 3.6);
            shield.lineTo(13.5, 8.2);
            shield.curveTo(13.5, 11.4, 11.0, 13.4, 8.0, 14.6);
            shield.curveTo(5.0, 13.4, 2.5, 11.4, 2.5, 8.2);
            shield.lineTo(2.5, 3.6);
            shield.closePath();
            g2.setColor(new Color(color.getRed(), color.getGreen(), color.getBlue(), 45));
            g2.fill(shield);
            g2.setColor(color);
            g2.setStroke(new BasicStroke(1.4f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
            g2.draw(shield);

            // Tiny check inside shield
            Path2D chk = new Path2D.Double();
            chk.moveTo(5.6, 8.2);
            chk.lineTo(7.3, 9.9);
            chk.lineTo(10.6, 6.4);
            g2.draw(chk);
            g2.dispose();
        }
    }

    /**
     * Crisp vector warning triangle icon.
     */
    public static final class WarningIcon extends JComponent {
        public WarningIcon() {
            setPreferredSize(new Dimension(16, 16));
            setMinimumSize(new Dimension(16, 16));
            setMaximumSize(new Dimension(16, 16));
            setOpaque(false);
        }

        @Override
        protected void paintComponent(Graphics g) {
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            Path2D tri = new Path2D.Double();
            tri.moveTo(8, 2);
            tri.lineTo(14.5, 13.5);
            tri.lineTo(1.5, 13.5);
            tri.closePath();
            g2.setColor(Theme.AMBER_SOFT);
            g2.fill(tri);
            g2.setColor(Theme.AMBER);
            g2.setStroke(new BasicStroke(1.4f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
            g2.draw(tri);
            g2.drawLine(8, 6, 8, 9);
            g2.fill(new Ellipse2D.Double(7.2, 11.1, 1.6, 1.6));
            g2.dispose();
        }
    }

    /**
     * Styles a JComboBox completely in dark obsidian with custom chevron & dark popup list.
     */
    public static <T> void styleDarkCombo(JComboBox<T> combo) {
        combo.setOpaque(false);
        combo.setFont(Theme.FONT_BODY);
        combo.setForeground(Theme.TEXT_PRIMARY);
        combo.setBackground(Theme.BG_INPUT);
        combo.setBorder(BorderFactory.createEmptyBorder(2, 10, 2, 6));
        combo.setPreferredSize(new Dimension(380, 34));
        combo.setUI(new BasicComboBoxUI() {
            @Override
            protected JButton createArrowButton() {
                JButton btn = new JButton() {
                    @Override
                    protected void paintComponent(Graphics g) {
                        Graphics2D g2 = (Graphics2D) g.create();
                        Theme.enableQualityHints(g2);
                        g2.setColor(Theme.TEXT_SECONDARY);
                        g2.setStroke(new BasicStroke(1.6f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
                        int cx = getWidth() / 2;
                        int cy = getHeight() / 2;
                        Path2D p = new Path2D.Double();
                        p.moveTo(cx - 4, cy - 2);
                        p.lineTo(cx, cy + 2.5);
                        p.lineTo(cx + 4, cy - 2);
                        g2.draw(p);
                        g2.dispose();
                    }
                };
                btn.setOpaque(false);
                btn.setContentAreaFilled(false);
                btn.setBorderPainted(false);
                btn.setFocusPainted(false);
                return btn;
            }

            @Override
            public void paint(Graphics g, JComponent c) {
                Graphics2D g2 = (Graphics2D) g.create();
                Theme.enableQualityHints(g2);
                RoundRectangle2D rr = new RoundRectangle2D.Double(0.5, 0.5, c.getWidth() - 1.0, c.getHeight() - 1.0, 10, 10);
                g2.setColor(Theme.BG_INPUT);
                g2.fill(rr);
                g2.setColor(Theme.BORDER_STRONG);
                g2.draw(rr);
                g2.dispose();
                super.paint(g, c);
            }

            @Override
            public void paintCurrentValueBackground(Graphics g, Rectangle bounds, boolean hasFocus) {
                // Handled by rounded background above.
            }

            @Override
            protected ComboPopup createPopup() {
                BasicComboPopup popup = new BasicComboPopup(comboBox) {
                    @Override
                    protected void configureList() {
                        super.configureList();
                        list.setBackground(Theme.BG_CARD);
                        list.setForeground(Theme.TEXT_PRIMARY);
                        list.setSelectionBackground(Theme.BG_ROW_HOVER);
                        list.setSelectionForeground(Theme.TEXT_PRIMARY);
                    }
                };
                popup.setBorder(BorderFactory.createLineBorder(Theme.BORDER_STRONG, 1));
                return popup;
            }
        });
        combo.setRenderer(new DefaultListCellRenderer() {
            @Override
            public java.awt.Component getListCellRendererComponent(
                    JList<?> list, Object value, int index, boolean isSelected, boolean cellHasFocus
            ) {
                JLabel lbl = (JLabel) super.getListCellRendererComponent(list, value, index, isSelected, cellHasFocus);
                lbl.setFont(Theme.FONT_BODY);
                lbl.setBorder(BorderFactory.createEmptyBorder(6, 10, 6, 10));
                if (index < 0) {
                    lbl.setOpaque(false);
                    lbl.setForeground(Theme.TEXT_PRIMARY);
                } else {
                    lbl.setOpaque(true);
                    lbl.setBackground(isSelected ? Theme.BG_ROW_HOVER : Theme.BG_CARD);
                    lbl.setForeground(Theme.TEXT_PRIMARY);
                }
                return lbl;
            }
        });
    }

    /**
     * Minimal slim translucent dark scrollbar.
     */
    public static final class DarkScrollBarUI extends BasicScrollBarUI {
        @Override
        protected void configureScrollBarColors() {
            this.trackColor = Theme.BG_CARD_INNER;
            this.thumbColor = new Color(0x33, 0x41, 0x55);
        }

        @Override
        protected JButton createDecreaseButton(int orientation) {
            return zeroButton();
        }

        @Override
        protected JButton createIncreaseButton(int orientation) {
            return zeroButton();
        }

        private JButton zeroButton() {
            JButton b = new JButton();
            b.setPreferredSize(new Dimension(0, 0));
            return b;
        }

        @Override
        protected void paintTrack(Graphics g, JComponent c, Rectangle r) {
            // Transparent track for ultra-clean feel
        }

        @Override
        protected void paintThumb(Graphics g, JComponent c, Rectangle r) {
            if (r.isEmpty() || !scrollbar.isEnabled()) {
                return;
            }
            Graphics2D g2 = (Graphics2D) g.create();
            Theme.enableQualityHints(g2);
            g2.setColor(isThumbRollover() ? new Color(0x47, 0x55, 0x69) : new Color(0x33, 0x41, 0x55));
            g2.fill(new RoundRectangle2D.Double(r.x + 2, r.y + 2, Math.max(4, r.width - 4), Math.max(16, r.height - 4), 6, 6));
            g2.dispose();
        }
    }
}
