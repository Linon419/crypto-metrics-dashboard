import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import OtcIndexTable from '../OtcIndexTable';

// Mock data for testing
const mockCoins = Array.from({ length: 25 }, (_, index) => ({
  symbol: `COIN${index + 1}`,
  otcIndex: (1000 + index * 10).toString(),
  explosionIndex: (300 + index * 5).toString(),
  schellingPoint: (50 + index).toString(),
  entryExitType: index % 3 === 0 ? 'entry' : index % 3 === 1 ? 'exit' : 'neutral',
  entryExitDay: index % 7 + 1,
  entryExitQuality: index % 2 === 0 ? '高质量进场' : '低质量进场',
  otcIndexChangePercent: ((Math.random() - 0.5) * 10).toFixed(2),
  explosionIndexChangePercent: ((Math.random() - 0.5) * 20).toFixed(2),
  previousDayData: {
    otc_index: (990 + index * 10).toString(),
    explosion_index: (290 + index * 5).toString()
  }
}));

describe('OtcIndexTable', () => {
  test('renders table with pagination controls', () => {
    render(<OtcIndexTable coins={mockCoins} />);
    
    // Check if table is rendered
    expect(screen.getByText('场外指数表')).toBeInTheDocument();
    
    // Check if pagination is present (should show when data > pageSize)
    expect(screen.getByText(/第.*条，共.*条/)).toBeInTheDocument();
  });

  test('shows page size selector', () => {
    render(<OtcIndexTable coins={mockCoins} />);
    
    expect(document.querySelector('.ant-select-selector')).toBeInTheDocument();
  });

  test('shows every coin on one page by default', () => {
    render(<OtcIndexTable coins={mockCoins} />);

    // Header row + 25 data rows
    expect(screen.getAllByRole('row')).toHaveLength(26);
    expect(screen.getByText('第 1-25 条，共 25 条')).toBeInTheDocument();
    expect(document.querySelector('.ant-pagination-options .ant-select-selection-item'))
      .toHaveTextContent('全部');
  });

  test('can switch from showing all back to paged rows', () => {
    render(<OtcIndexTable coins={mockCoins} />);

    fireEvent.mouseDown(document.querySelector('.ant-pagination-options .ant-select-selector'));
    fireEvent.click(screen.getByTitle('10 条/页'));

    // Header row + 10 data rows
    expect(screen.getAllByRole('row')).toHaveLength(11);
    expect(screen.getByText('第 1-10 条，共 25 条')).toBeInTheDocument();
  });

  test('handles empty data gracefully', () => {
    render(<OtcIndexTable coins={[]} />);
    
    // Should still render the table structure
    expect(screen.getByText('场外指数表')).toBeInTheDocument();
    
    expect(document.querySelector('.ant-table-empty')).toBeInTheDocument();
  });

  test('shows loading state', () => {
    render(<OtcIndexTable coins={mockCoins} loading={true} />);
    
    expect(document.querySelector('.ant-spin-spinning')).toBeInTheDocument();
  });

  test('calls onCoinSelect when symbol is clicked', () => {
    const onCoinSelect = jest.fn();
    render(
      <OtcIndexTable
        coins={mockCoins.slice(0, 3)}
        onCoinSelect={onCoinSelect}
        selectedCoin="COIN2"
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'COIN2' }));

    expect(onCoinSelect).toHaveBeenCalledWith('COIN2');
    expect(screen.getByRole('button', { name: 'COIN2' })).toHaveClass('is-active');
  });

  test('renders coin logos in the symbol column', () => {
    render(<OtcIndexTable coins={[{ ...mockCoins[0], logo_url: 'https://example.com/coin1.png' }]} />);

    const logos = screen.getAllByAltText('COIN1 logo');
    expect(logos.length).toBeGreaterThan(0);
    expect(logos[0].getAttribute('src')).toMatch(
      /^http:\/\/localhost:3001\/api\/logos\/COIN1\?v=20260623-new-symbol-logos-v2-[a-z0-9]+$/
    );
  });

  test('tags a move from below zero to zero as turning positive', () => {
    const coinAt = (symbol, prevExplosion, currExplosion) => ({
      ...mockCoins[0],
      symbol,
      explosionIndex: String(currExplosion),
      previousDayData: { otc_index: '1000', explosion_index: String(prevExplosion) },
    });
    render(<OtcIndexTable coins={[coinAt('FLIP', -5, 0), coinAt('ZERO', 0, 5)]} onCoinSelect={jest.fn()} />);

    const rowTags = symbol => Array.from(
      screen.getByRole('button', { name: symbol }).closest('tr').querySelectorAll('.ant-tag')
    ).map(tag => tag.textContent);

    expect(rowTags('FLIP')).toContain('负转正');
    expect(rowTags('ZERO')).not.toContain('负转正');
  });

  test('hides the schelling point column when no coin has a value', () => {
    const { unmount } = render(
      <OtcIndexTable coins={mockCoins.slice(0, 3).map(coin => ({ ...coin, schellingPoint: null }))} />
    );
    expect(screen.queryByText('谢林点')).not.toBeInTheDocument();
    unmount();

    render(<OtcIndexTable coins={mockCoins.slice(0, 3)} />);
    expect(screen.getByText('谢林点')).toBeInTheDocument();
  });

  test('renders asterisk momentum indicator', () => {
    render(
      <OtcIndexTable
        coins={[
          {
            symbol: 'SNDK',
            otcIndex: 1529,
            explosionIndex: 249,
            entryExitType: 'entry',
            entryExitDay: 34,
            momentumIndicators: ['*']
          }
        ]}
      />
    );

    expect(screen.getByText('*')).toBeInTheDocument();
  });
});
