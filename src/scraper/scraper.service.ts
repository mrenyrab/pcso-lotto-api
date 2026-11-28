import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import puppeteer, { Browser } from 'puppeteer';
import * as cheerio from 'cheerio';
import { LottoRepository } from '../lotto/lotto.repository.js';
import { CreateLottoDto } from '../lotto/dto/create-lotto.dto.js';
import { MONTHS } from '../contants/months.constants.js';
import { GameType } from '../contants/game.constants.js';

@Injectable()
export class ScraperService {
  private readonly logger = new Logger(ScraperService.name);
  constructor(private readonly lottoRepository: LottoRepository) {}

  private parseDrawDate(rawDate: string): Date {
    const parsed = new Date(rawDate);

    if (Number.isNaN(parsed.getTime())) {
      return new Date(NaN);
    }

    const year = parsed.getFullYear();
    const month = parsed.getMonth();
    const day = parsed.getDate();

    // Use noon UTC so the day does not shift when converted back in local time
    return new Date(Date.UTC(year, month, day, 12, 0, 0, 0));
  }

  private getGameType(gameName: string): GameType {
    const name = gameName.trim().toUpperCase();

    if (/^(2D|3D|4D|6D)\b/.test(name)) return GameType.DIGIT;
    return GameType.LOTTO;
  }

  private getManilaToday() {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    }).formatToParts(new Date());

    return {
      year: Number(parts.find((part) => part.type === 'year')?.value),
      monthIndex:
        Number(parts.find((part) => part.type === 'month')?.value) - 1,
      day: Number(parts.find((part) => part.type === 'day')?.value),
    };
  }

  private parseTableHtml(html: string): CreateLottoDto[] {
    const $ = cheerio.load(html);
    const records: CreateLottoDto[] = [];

    const allRows = $('table tbody tr');
    this.logger.log(`📊 Found ${allRows.length} total rows`);

    $('table tbody tr').each((_, row) => {
      const cols = $(row).find('td');
      if (cols.length >= 4) {
        const rawGame = $(cols[0]).text().trim();
        const rawCombination = $(cols[1]).text().trim();
        const rawDate = $(cols[2]).text().trim();
        const rawJackpot = $(cols[3]).text().trim();
        const rawWinners = cols.length > 4 ? $(cols[4]).text().trim() : '0';

        const numbers = rawCombination
          .split('-')
          .map((n) => parseInt(n.trim(), 10))
          .filter((n) => !isNaN(n));

        if (numbers.length >= 2 && rawDate) {
          const parsedDate = this.parseDrawDate(rawDate);

          if (!isNaN(parsedDate.getTime())) {
            records.push({
              gameName: rawGame,
              numbers,
              type: this.getGameType(rawGame),
              drawDate: parsedDate,
              jackpot: parseFloat(rawJackpot.replace(/,/g, '')) || 0,
              winners: parseInt(rawWinners.replace(/,/g, ''), 10) || 0,
            });
          }
        }
      }
    });

    return records;
  }

  /**
   * Automates the PCSO search form using Puppeteer with resilient selector matching
   */
  async fetchWithBrowser(
    startMonth: string,
    startDay: number,
    endMonth: string,
    endDay: number,
    year: number,
  ): Promise<CreateLottoDto[]> {
    const targetUrl = process.env.PCSO_URL?.trim();
    let browser: Browser | null = null;

    if (!targetUrl) {
      throw new Error('PCSO_URL is not defined in environment variables.');
    }

    try {
      browser = await puppeteer.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      });

      const page = await browser.newPage();

      // Configure viewport and authentic browser headers
      await page.setViewport({ width: 1366, height: 768 });
      await page.setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      );

      this.logger.log(`Navigating to ${targetUrl}...`);
      const response = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      const pageInfo = await page.evaluate(() => ({
        title: document.title,
        text: (document.body?.innerText ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 1000),
        selectCount: document.querySelectorAll('select').length,
      }));
      this.logger.log(
        `PCSO response: status=${response?.status() ?? 'unknown'}, url=${page.url()}, title=${pageInfo.title}, selects=${pageInfo.selectCount}`,
      );
      this.logger.log(`PCSO page text: ${pageInfo.text}`);

      // 1. Wait for dropdown controls to mount in the DOM
      await page.waitForSelector('select', { timeout: 15000 });

      // 2. Dynamically set all date dropdown values in the browser context
      await page.evaluate(
        (sMonth, sDay, sYear, eMonth, eDay, eYear) => {
          const setSelectValue = (
            partialKeyword: string,
            targetVal: string,
          ) => {
            const select = Array.from(document.querySelectorAll('select')).find(
              (el) =>
                el.name?.toLowerCase().includes(partialKeyword.toLowerCase()) ||
                el.id?.toLowerCase().includes(partialKeyword.toLowerCase()),
            );

            if (select) {
              const option = Array.from(select.options).find(
                (opt) =>
                  opt.value.trim().toLowerCase() === targetVal.toLowerCase() ||
                  opt.text.trim().toLowerCase() === targetVal.toLowerCase(),
              );

              if (option) {
                select.value = option.value;
                select.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
          };

          // Populate start date
          setSelectValue('startmonth', sMonth);
          setSelectValue('startdate', sDay.toString());
          setSelectValue('startyear', sYear.toString());

          // Populate end date
          setSelectValue('endmonth', eMonth);
          setSelectValue('endday', eDay.toString());
          setSelectValue('endyear', eYear.toString());
        },
        startMonth,
        startDay,
        year,
        endMonth,
        endDay,
        year,
      );

      // 3. Click the Search/Submit button and wait for the table reload
      await Promise.all([
        page
          .waitForNavigation({ waitUntil: 'networkidle2', timeout: 45000 })
          .catch(() => null),
        page.evaluate(() => {
          const submitBtn = Array.from(
            document.querySelectorAll(
              'input[type="submit"], button, input[type="button"]',
            ),
          ).find((el: any) => {
            const val = (
              el.value ||
              el.name ||
              el.id ||
              el.innerText ||
              ''
            ).toLowerCase();
            return val.includes('search') || val.includes('submit');
          }) as HTMLElement;

          if (submitBtn) {
            submitBtn.click();
          }
        }),
      ]);

      // 4. Extract and parse the rendered DOM
      const html = await page.content();
      return this.parseTableHtml(html);
    } finally {
      if (browser) {
        await browser.close();
      }
    }
  }

  /**
   * Backfill specific month and year
   */
  async runBackfillMonthYear(month: string, year: number) {
    const monthName =
      month.charAt(0).toUpperCase() + month.slice(1).toLowerCase();
    const monthIndex = Object.values(MONTHS).findIndex(
      (m) => m.toLowerCase() === monthName.toLowerCase(),
    );

    if (monthIndex === -1) {
      throw new BadRequestException(`Invalid month: ${month}`);
    }

    const today = this.getManilaToday();
    if (
      year > today.year ||
      (year === today.year && monthIndex > today.monthIndex)
    ) {
      throw new BadRequestException('Cannot backfill a future date.');
    }

    const monthLastDay = new Date(year, monthIndex + 1, 0).getDate();
    const lastDay =
      year === today.year && monthIndex === today.monthIndex
        ? today.day
        : monthLastDay;

    this.logger.log(
      `Scraping ${monthName} 1-${lastDay}, ${year} with Puppeteer...`,
    );

    const records = await this.fetchWithBrowser(
      monthName,
      1,
      monthName,
      lastDay,
      year,
    );

    this.logger.log(`Parsed ${records.length} records from table.`);

    if (records.length === 0) {
      return { saved: 0, modified: 0, sample: [] };
    }

    const result = await this.lottoRepository.bulkUpsert(records);

    return {
      saved: result.upserted,
      modified: result.modified,
      // sample: records.slice(0, 3), // display sample records saved
    };
  }

  /** Backfill a specific day, month, and year. */
  async runBackfillDayMonthYear(day: number, month: string, year: number) {
    const monthName =
      month.charAt(0).toUpperCase() + month.slice(1).toLowerCase();
    const monthIndex = Object.values(MONTHS).findIndex(
      (value) => value.toLowerCase() === month.toLowerCase(),
    );

    if (monthIndex === -1) {
      throw new BadRequestException(`Invalid month: ${month}`);
    }

    const lastDay = new Date(year, monthIndex + 1, 0).getDate();
    if (!Number.isInteger(day) || day < 1 || day > lastDay) {
      throw new BadRequestException('Invalid day for the selected month.');
    }

    const today = this.getManilaToday();
    if (
      year > today.year ||
      (year === today.year && monthIndex > today.monthIndex) ||
      (year === today.year &&
        monthIndex === today.monthIndex &&
        day > today.day)
    ) {
      throw new BadRequestException('Cannot backfill a future date.');
    }

    const records = await this.fetchWithBrowser(
      monthName,
      day,
      monthName,
      day,
      year,
    );
    if (records.length === 0) {
      return { saved: 0, modified: 0, sample: [] };
    }

    const result = await this.lottoRepository.bulkUpsert(records);
    return {
      saved: result.upserted,
      modified: result.modified,
      sample: records.slice(0, 3),
    };
  }

  /**
   * Backfill January through the current date, or the full year if it has passed.
   */
  async backfillYear(year: number) {
    const today = this.getManilaToday();
    if (!Number.isInteger(year) || year < 1 || year > today.year) {
      throw new BadRequestException(
        'Year must be a valid year up to the current year.',
      );
    }

    const monthNames = Object.values(MONTHS);
    let total = 0;
    const lastMonthIndex = year === today.year ? today.monthIndex : 11;

    for (let monthIndex = 0; monthIndex <= lastMonthIndex; monthIndex++) {
      const monthName = monthNames[monthIndex];
      const monthLastDay = new Date(year, monthIndex + 1, 0).getDate();
      const lastDay =
        year === today.year && monthIndex === today.monthIndex
          ? today.day
          : monthLastDay;

      this.logger.log(`Fetching ${monthName} 1-${lastDay}, ${year}...`);
      try {
        const records = await this.fetchWithBrowser(
          monthName,
          1,
          monthName,
          lastDay,
          year,
        );
        if (records.length > 0) {
          const res = await this.lottoRepository.bulkUpsert(records);
          total += res.upserted + res.modified;
        }
      } catch (err: any) {
        this.logger.error(`Error scraping ${monthName}: ${err.message}`);
      }
    }

    return { totalRecordsProcessed: total };
  }

  async backfill2026() {
    return this.backfillYear(2026);
  }

  /**
   * Automated Daily Cron Job
   * Runs daily at 09:45 PM PST to ensure evening draw results are fully published.
   */
  @Cron('45 21 * * *', { timeZone: 'Asia/Manila' })
  async handleDailyScrape(): Promise<void> {
    this.logger.log('Starting automated daily lotto scrape at 09:45 PM...');
    const now = new Date();
    const month = Object.values(MONTHS)[now.getMonth()];
    const day = now.getDate();
    const year = now.getFullYear();

    try {
      const records = await this.fetchWithBrowser(month, day, month, day, year);

      if (records.length > 0) {
        const result = await this.lottoRepository.bulkUpsert(records);
        this.logger.log(
          `Daily sync complete: ${result.upserted} inserted, ${result.modified} updated.`,
        );
      } else {
        this.logger.warn(`No draws found for ${month} ${day}, ${year}.`);
      }
    } catch (err: any) {
      this.logger.error(`Daily scraper failed: ${err.message}`, err.stack);
    }
  }
}
