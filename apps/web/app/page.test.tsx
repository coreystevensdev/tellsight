import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import LandingPage from './page';

describe('LandingPage', () => {
  it('renders the product story and primary navigation', () => {
    render(<LandingPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: /your spreadsheet,\s*actually explained/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See the demo' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
      'href',
      '/login',
    );

    const storyHeadings = screen.getAllByRole('heading', { level: 2 });
    expect(storyHeadings.map((heading) => heading.textContent)).toEqual([
      'Ask it directly, instead of hunting through charts.',
      'You can check the math.',
      "It also watches for what you'd otherwise miss.",
      'It arrives whether or not you log in.',
      'Claude gets the results, not your spreadsheet.',
    ]);
  });

  // The API's prompt tests hold these three to what assembly.ts prints.
  it('names the single details that can still reach Claude', () => {
    render(<LandingPage />);

    const privacy = screen
      .getByRole('heading', { name: 'Claude gets the results, not your spreadsheet.' })
      .closest('section');

    expect(privacy).toHaveTextContent('the amount, category and month of an unusual payment');
    expect(privacy).toHaveTextContent('the smallest and largest amounts in a category');
    expect(privacy).toHaveTextContent('the name of your biggest customer');
  });
});
