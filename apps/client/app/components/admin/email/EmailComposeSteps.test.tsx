import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AccordionGroup, Chip } from '@mui/joy';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { COMPOSE_STEPS, EmailComposeStep } from './EmailComposeSteps';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('EmailComposeStep', () => {
  it('numbers each step by its place in the compose flow', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <AccordionGroup>
          {COMPOSE_STEPS.map(step => (
            <EmailComposeStep key={step.id} id={step.id}>
              <span>{`${step.id} body`}</span>
            </EmailComposeStep>
          ))}
        </AccordionGroup>
      </CssVarsProvider>
    );

    expect(COMPOSE_STEPS.map(step => step.id)).toEqual(['template', 'content', 'preview', 'audience', 'send']);
    COMPOSE_STEPS.forEach((step, i) => {
      const section = screen.getByTestId(`email-compose-step-${step.id}`);
      expect(screen.getByTestId(`email-compose-step-${step.id}-number`)).toHaveTextContent(String(i + 1));
      expect(section).toHaveTextContent(step.title);
      expect(section).toHaveTextContent(`${step.id} body`);
    });
  });

  it('shows a badge beside the title', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <EmailComposeStep id="send" badge={<Chip data-testid="badge">Test mode</Chip>}>
          <span>body</span>
        </EmailComposeStep>
      </CssVarsProvider>
    );

    expect(screen.getByTestId('email-compose-step-send')).toContainElement(screen.getByTestId('badge'));
  });
});
